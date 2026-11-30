# ResolveOps 分布式执行层设计文档

Nov 28, 2026 · @Simon Fang

## 背景与目标

目标：把 ResolveOps 从单进程执行改成多 worker 的分布式执行层，并用故障注入证明三件事——**任务不丢、修复只生效一次、每个运行都能结束**。

- 现在每个 JVM 只有一个调查线程和一个容量为 8 的内存队列。进程崩溃时，排队中和运行中的任务都会丢失，取消也只在本机生效。
- v2 评估已经证明“后端规则做决策”在单机上可靠（1,140 次试验 0 次违规修复建议）。这次要证明它在崩溃、网络分区和重复投递下同样可靠。
- 产出：一份可复现的实验报告，以及一条数字全部来自本项目实验的简历 bullet。

## 范围、非目标与约束

这次只做“执行层”：agent 的调查逻辑、判定规则和 v2 评估都不动。

**范围**

- 基于 PostgreSQL 的持久化任务队列，取代内存线程池
- 租约（lease）、心跳和 fencing token，防止“僵尸 worker”写数据
- 按阶段的检查点，崩溃后从断点继续
- 跨节点取消和截止时间清扫
- 审批后的修复经 outbox 异步执行，调用一个带幂等 key 的模拟外部订阅服务
- 队列背压；跨 worker 共享的模型限流放在可选部分
- 故障注入工具和不变量检查器

**非目标**

- PostgreSQL 高可用和主备切换、多区域部署
- 消息的 exactly-once 投递：采用“至少一次 + 幂等”，只保证副作用生效一次
- 第一版不引入 Kafka 和 Kubernetes

**约束**

- 沿用现有 Java 17 / Spring Boot 代码库和单实例 PostgreSQL 16，多节点用 docker compose 跑
- 时间：求职期间兼职，约 2–3 周
- 本地只有一个模型后端，吞吐会被模型卡住。扩展性实验用固定延迟的桩模型，正确性实验再用真实模型

## 现状

现有代码里，提交幂等和修复幂等已经做对了；缺的是“谁在跑、跑到哪”的持久化记录，所以运行无法被别的节点接手。（依据 main 分支，2026-11-28）

| 部分 | 现在的实现 | 放到多节点下的问题 |
| --- | --- | --- |
| 执行 | `SupportRunService` 里 1 个线程的 `ThreadPoolExecutor`，容量 8 的 `ArrayBlockingQueue`，满了用 `AbortPolicy` 拒绝 | 队列在内存里，崩溃即丢；只能单机 |
| 运行状态 | `support_run.status`：PENDING → RUNNING → COMPLETED / FAILED / INTERRUPTED，`start()` 用 `WHERE status='PENDING'` 条件更新 | 没有执行者和进度记录，崩溃后无人接手 |
| 提交幂等 | `UNIQUE(actor_id, case_id, request_key)` | 可直接复用 |
| 证据与事件 | `support_evidence` 快照、`support_run_event` 事件日志 | 可作为检查点的基础 |
| 取消 | 内存里的 `Sinks` 信号加 `SupportBudget` 标志 | 只对本 JVM 内的运行生效 |
| 超时 | 查询运行时把超过截止时间的标为 INTERRUPTED | 靠读触发，没人查就一直悬着 |
| 修复 | 另一人审批后执行：`support_action_operation.business_key` 唯一，订阅按 `version` 条件更新 | 已是幂等设计，但在同一个库的本地事务里完成，还没有“外部副作用”这个真正的分布式难点 |

## 总体架构

所有节点都是无状态的：运行、租约、检查点和修复 outbox 都存在 PostgreSQL 里，所以任何一个 worker 崩溃，别的节点都能从数据库里接着做。

&#91;embedded content: 分布式执行层架构 · 4 类节点共享一个 PostgreSQL\]

worker 与数据库、executor 与外部服务之间都经过 Toxiproxy，故障注入实验就在这两条连接上制造分区和延迟。API 节点之间不直接通信，跨节点取消也是通过数据库里的标志完成的。

## 数据模型

不新建队列表：`support_run` 本身就是队列，加上租约字段即可。新增一张检查点表，修复操作表升级为 outbox。所有时间都用数据库的 `now()`，不用 worker 本机时钟。

```sql
-- 1. support_run 兼作任务队列
CREATE SEQUENCE support_lease_token;
ALTER TABLE support_run
  ADD COLUMN attempt          INT         NOT NULL DEFAULT 0,
  ADD COLUMN max_attempts     INT         NOT NULL DEFAULT 3,
  ADD COLUMN next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN lease_owner      VARCHAR(64),
  ADD COLUMN lease_token      BIGINT,      -- fencing token，每次领取都从序列取新值
  ADD COLUMN lease_expires_at TIMESTAMPTZ,
  ADD COLUMN cancel_requested BOOLEAN     NOT NULL DEFAULT false,
  ADD COLUMN last_error       VARCHAR(200);
CREATE INDEX support_run_claimable ON support_run (next_attempt_at)
  WHERE status IN ('PENDING', 'RUNNING');

-- 2. 按阶段的检查点：同一阶段只能提交一次
CREATE TABLE support_run_step (
  run_id       VARCHAR(64) NOT NULL REFERENCES support_run(id),
  step_key     VARCHAR(32) NOT NULL,  -- INVESTIGATE / FACTS / DECIDE
  lease_token  BIGINT      NOT NULL,  -- 写入时持有的租约，供检查器核对
  output       JSONB       NOT NULL,
  completed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, step_key)
);
ALTER TABLE support_evidence  ADD COLUMN lease_token BIGINT;
ALTER TABLE support_run_event ADD COLUMN lease_token BIGINT;

-- 3. 修复操作表升级为 outbox：审批事务里写入，由 executor 领取执行
ALTER TABLE support_action_operation
  ADD COLUMN next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN lease_owner      VARCHAR(64),
  ADD COLUMN lease_token      BIGINT,
  ADD COLUMN lease_expires_at TIMESTAMPTZ;
-- 对外调用的 Idempotency-Key 直接用已有的 business_key

-- 4. 模拟外部订阅服务自己的账本（独立进程、独立 schema）
--    写账本和改订阅在同一个事务里，同一个 key 的并发请求在主键上排队
CREATE TABLE provider_activation (
  idempotency_key VARCHAR(256) PRIMARY KEY,
  request_hash    CHAR(64)     NOT NULL,  -- 同一个 key 但请求内容不同：返回 422，不当作重放
  subscription_id VARCHAR(64)  NOT NULL,
  applied_at      TIMESTAMPTZ  NOT NULL DEFAULT now()
);
```

领取一个运行只需要一条 SQL。`FOR UPDATE SKIP LOCKED` 让多个 worker 同时领取时互不阻塞，也不会领到同一行：

```sql
WITH next AS (
  SELECT id FROM support_run
  WHERE status IN ('PENDING', 'RUNNING')
    AND (lease_expires_at IS NULL OR lease_expires_at < now())
    AND next_attempt_at <= now()
    AND attempt < max_attempts
    AND NOT cancel_requested
  ORDER BY next_attempt_at
  LIMIT 1
  FOR UPDATE SKIP LOCKED)
UPDATE support_run r
SET status = 'RUNNING', attempt = r.attempt + 1, lease_owner = :worker,
    lease_token = nextval('support_lease_token'),
    lease_expires_at = now() + interval '30 seconds',
    next_attempt_at = now() + interval '30 seconds' * power(2, r.attempt)  -- 这次若崩溃，最早何时能再被领取：30s、60s、120s
FROM next WHERE r.id = next.id
RETURNING r.id, r.lease_token, r.attempt;
```

之后 worker 的**每一次写入**都先在同一事务里执行 `SELECT … FROM support_run WHERE id = :id AND lease_token = :token``  AND status = 'RUNNING' ``  FOR UPDATE `。查不到行，就说明租约已被别人接走，或者这个运行已经被清扫器、取消结束，整个事务回滚。

## 关键流程

一个运行只有三种结局：完成、被取消或超时、重试次数用完。崩溃不是结局，只会让它回到“可领取”。

&#91;embedded content: 运行的生命周期 · 6 个状态\]

1. **提交**：API 插入 PENDING 运行（`request_key` 保证幂等）。未结束的运行超过上限时，返回 `429`。
2. **领取**：worker 执行数据模型一节的领取 SQL，拿到新的 `lease_token`，`attempt` 加 1。
3. **续约**：每 10 秒带 token 做一次条件更新，延长租约并顺便读回 `cancel_requested`，以及是否已过截止时间（清扫器不动持有有效租约的运行，超时只能由 worker 自己发现）。更新了 0 行就说明租约已丢，立刻停下，不再写任何东西。心跳在独立线程里执行，模型调用再久也不会挡住续约。
4. **按阶段执行**：INVESTIGATE（工具读取，写入证据）→ FACTS（模型生成事实）→ DECIDE（后端规则判定并校验）。每个阶段的产出和检查点在同一个带 token 校验的事务里提交。
5. **接手**：新 worker 先读 `support_run_step`，跳过已提交的阶段，从第一个未完成的阶段开始。
6. **结束**：DECIDE 提交时带 token 写入终态。清扫器每 30 秒扫一次：次数用完的记 FAILED，超过截止时间或已取消、且没有有效租约的记 INTERRUPTED。
7. **主动释放**：可预期的失败（模型返回 5xx、取令牌超时、工具报错）不必等租约过期。在带 token 的事务里写入 `last_error`，把 `lease_expires_at` 设为 `now()`，并按指数退避设置 `next_attempt_at`。只有 `kill -9` 这类崩溃才靠租约过期兜底。
8. **取消**：任何 API 节点把 `cancel_requested` 置为 true。还没被领取的运行直接记 INTERRUPTED；运行中的，由 worker 在下次心跳或阶段边界看到后停下。
9. **修复执行**：审批通过的事务里同时插入一条 PENDING 的 `support_action_operation`（即 outbox）。executor 用同样的租约方式领取，以 `business_key` 作为 Idempotency-Key 调用外部服务，并带上审批时看到的订阅 version 作为前提条件。超时就用同一个 key 重试；外部确认后，再按 `version` 条件更新本地订阅并标记 VERIFIED。如果外部服务发现 version 已经变了，就返回 409，操作记为 STALE 并退回人工复核，不再重试。否则审批之后订阅被改过，修复会建立在过期的判断上。

## 正确性

系统承诺四条不变量，每条都由数据库约束或带条件的更新保证，不依赖 worker “自觉”。实验结束后由检查器用 SQL 逐条核对。

| 不变量 | 靠什么保证 | 检查器怎么验证 |
| --- | --- | --- |
| I1 不丢任务：已提交的运行最终都会被处理 | 运行在提交事务里落库；租约到期后任何 worker 都能重新领取 | 队列排空后，没有处于 PENDING / RUNNING 的运行 |
| I2 每个运行都会结束 | `attempt` 上限、截止时间和清扫器：超过次数记 FAILED，超时或取消记 INTERRUPTED | 每个运行都有终态和 `finished_at` |
| I3 修复最多生效一次 | `business_key` 唯一、订阅 `version` 条件更新、外部服务按 Idempotency-Key 去重 | `provider_activation` 里每个提案最多一行，且与 VERIFIED 的操作一一对应 |
| I4 丢了租约的 worker 写不进任何数据 | 每次写入都按 `lease_token` 锁行校验（fencing） | 每条证据、事件、检查点的 `lease_token` 都等于写入时该运行最近一次领取的 token。为此领取时在同一事务里写一条 CLAIMED 事件；写入和领取的时间都用 clock\_timestamp()，它在持锁期间取值，能排出真实先后；now() 是事务开始时间，会造成误报 |

**为什么 fencing 是必须的**：一个 worker 可能因为长 GC、被 `SIGSTOP` 暂停或网络分区，比租约多卡住几十秒。这段时间里别的 worker 已经接手。它恢复后并不知道自己失去了租约，只有数据库层的 token 校验能拦住它的写入。

**边界情况**

- **事务提交前崩溃**：本阶段的证据和检查点一起回滚，接手者重做整个阶段；工具都是只读的，重做安全。
- **模型输出不确定**：提交前崩溃就重新生成一次；一旦提交，接手者只读检查点，不再调用模型。
- **外部调用超时、结果未知**：用同一个 Idempotency-Key 重试；外部服务已生效就返回原结果。
- **重复提交**：已有的 `request_key` 唯一约束返回同一个运行。
- **毒任务（每次都崩）**：达到 `max_attempts` 后记 FAILED 并写入 `last_error`，不会无限重试。
- **租约过期却没人接手**：被取消、超时或次数用完而结束的运行不会再被领取，旧 worker 手里的 token 就一直和数据库里的相等。如果校验只比 token，它从暂停中恢复后还能往已结束的运行里写证据，甚至改写终态。所以校验同时要求 `status = 'RUNNING'`；DECIDE 阶段再加上 `NOT cancel_requested`，保证取消之后不会再产生修复提案。

## 流量控制

限流和背压只影响快慢，不影响正确性：Redis 挂掉时退化为每个 worker 自己限流，四条不变量照样成立。

- **模型限流**：所有 worker 共享一个 Redis 令牌桶，用 Lua 脚本原子地取令牌，同时限制每秒调用数和并发数。取不到令牌就等待，等待期间照常心跳，避免租约过期。
- **worker 自我保护**：每个 worker 进程有固定的并发上限，本地没有空位时不去领取新任务，把任务留给其他节点。
- **队列背压**：API 提交前按租户和全局分别统计未结束的运行数，超过上限就返回 `429` 和 `Retry-After`，取代现在内存队列的 `AbortPolicy`。租户上限防止一个客户刷满队列、拖慢所有人。两个 API 节点同时计数时可能略微超出上限，作为软限制可以接受。
- **唤醒**：空闲时每 1–2 秒轮询一次；可以加 PostgreSQL 的 `LISTEN/NOTIFY` 缩短取任务延迟，但不依赖它，通知丢了也会被下一次轮询捕到。

## 故障注入与评估

每个实验都是“批量提交 → 注入故障 → 等队列排空 → 检查器核对 I1–I4”。任何一条不变量被破坏，该实验就算失败，并保留现场数据库供排查。

| 实验 | 注入的故障 | 主要验证 |
| --- | --- | --- |
| E1 随机杀进程 | 运行中随机 `kill -9` worker（工具读取中、模型调用中、提交前后） | I1、I2；崩溃后多久恢复 |
| E2 僵尸 worker | `SIGSTOP` 暂停 worker 超过租约，接手发生后再 `SIGCONT` | I4：旧 worker 的写入全部被拒 |
| E3 网络分区 | 用 Toxiproxy 切断或拖慢 worker 与数据库之间的连接 | I1、I4 |
| E4 结果未知的外部调用 | 模拟订阅服务生效后故意超时不回响应；executor 也随机崩溃 | I3：每个提案在外部账本里最多一行 |
| E5 重复与取消 | 同一 `request_key` 重复提交；运行中从另一个 API 节点发取消 | 一次提交只产生一个运行；取消跨节点生效 |
| E6 扩展性 | 无故障；worker 数依次为 1、2、4、8，桩模型固定延迟 | 吞吐和 p95 延迟随 worker 数的变化 |
| E7 数据库重启 | 运行中重启 PostgreSQL 容器，包括有事务正在 COMMIT 的时刻 | I1–I4；worker 遇到连接错误就放弃租约、重连后重新领取，结果未知的提交不会造成重复修复 |

**记录的指标**：每分钟完成的运行数；端到端 p50 / p95 延迟；崩溃后从租约到期到任务重新开始的时间；重做的阶段占比；每个运行的模型调用次数；被 fencing 拒绝的写入次数；租约被判过期、但原 worker 其实还活着的次数（误判，用来调租约时长）。

**两个诚实性规则**

- E6 用桩模型，是因为本地只有一个模型后端，真实模型会把吞吐卡在模型上。报告和简历里都要写明这一点。
- E1–E5 用桩模型和真实模型各跑一遍。实验脚本、随机种子和原始结果全部提交到仓库，和 v2 评估的做法一致。

## 里程碑与工作量

先做持久化队列和租约：第一周结束时就要能跑通 E1（kill -9 后不丢任务），这是整个项目成立的前提。

&#91;embedded content: 里程碑 · 3 周 + 可选部分\]

关口没过就不进入下一周。时间不够时，先砍可选部分和 E6，不降低正确性实验的标准。

## 风险、备选方案与待定问题

先用 PostgreSQL 把正确性做扎实，Kafka 留到第二版；最大的风险是范围膨胀，而不是技术本身。

| 方案 | 优点 | 代价 | 结论 |
| --- | --- | --- | --- |
| PostgreSQL 队列（本设计） | 队列和业务数据在同一个事务里，正确性最容易说清；不增加组件 | 吞吐上限较低，但本项目单次运行是秒级，远达不到瓶颈 | 第一版采用 |
| Kafka | 按租户分区保证顺序；能讲 consumer group、rebalance、offset 提交这些常见面试点 | 需要 outbox 把消息发出去；rebalance 时的重复消费仍要靠幂等；多一个要运维的组件 | 第二版可选 |
| Temporal 一类的持久化执行框架 | 重试、检查点、超时都开箱即用 | 核心难点都被框架藏起来，作为作品集就看不出你的理解 | 不采用；README 里写一段对比 |

**风险**

- **范围膨胀**：按里程碑逐个交付，第一周结束时就要有能跑的 E1 实验。
- **模型拖慢实验**：正确性实验先全部用桩模型跑通，再抽样用真实模型复验。
- **单点 PostgreSQL**：数据库本身挂掉不在本次容错范围内，报告里写明。数据库重启则在范围内（E7）。以后若换成异步复制的高可用集群，切换可能让序列回退、重复发出同一个 lease\_token，到时 fencing 还要比较 lease\_owner，或改用随机的 claim\_id，见[高可用拓展笔记](https://claude.ai/artifact/7hzfMeKQG9H4Xprcv5srj6)第 6 节。

**待定问题**

- 检查点做到“阶段”级是否足够，还是要细到每次工具调用？建议先做阶段级，用 E1 的“重做阶段占比”来判断。
- 修复审批后自动执行，还是保留“操作员点击执行”？这影响产品语义，需要你来定。
- 租约 30 秒、心跳 10 秒是初始值，由 E1 / E2 的恢复时间和误判率来调。
