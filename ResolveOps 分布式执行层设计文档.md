# ResolveOps 分布式执行层设计文档

最后更新：2026-11-30

## 背景与目标

目标：把 ResolveOps 从单进程执行改成多 worker 的分布式执行层，并用故障注入证明三件事：**worker 崩溃不丢任务、失去租约的 worker 写不进数据、修复在外部最多生效一次**。

- 现在每个 JVM 只有一个调查线程和一个容量为 8 的内存队列。进程崩溃时，排队中和运行中的任务都会丢失，取消也只在本机生效。
- v2 评估已经证明“后端规则做决策”在单机上可靠（1,140 次试验 0 次违规修复建议）。这次要证明它在 worker 崩溃、暂停和外部调用结果未知时同样可靠。
- 求职期间分两段交付，每段都能单独成立：第一段做持久队列和租约，第二段做修复 outbox 和外部服务。其余功能排在两段之后。
- 产出：一份可复现的实验报告，以及一条数字全部来自本项目实验的简历 bullet。

## 范围、非目标与约束

这次只做“执行层”：agent 的调查逻辑、判定规则和 v2 评估都不动；修复仍然要求另一人批准、发起人确认执行。

**第一段：持久队列与租约（约 1 周）**

- 基于 PostgreSQL 的持久化任务队列，取代内存线程池
- 租约、心跳和 fencing token，防止“僵尸 worker”写数据
- 阶段检查点：证据随工具调用逐条写入，接手后从第一个未提交的阶段重做
- 清扫器、主动释放、跨节点取消和全局 429 背压

**第二段：修复 outbox 与外部服务（约 1 周）**

- 发起人点击执行的事务写入 outbox，由 executor 异步调用外部服务
- 模拟外部订阅服务作为订阅状态的权威，按幂等 key 去重
- 同 key 重试和本地投影同步，处理“外部已生效、本地没同步”

**两段之后，按需再做**

- 跨 worker 共享的 Redis 模型限流、按租户背压
- 网络分区（E3）、扩展性曲线（E6）、数据库重启（E7）实验

**非目标**

- PostgreSQL 高可用和主备切换、多区域部署
- 消息的 exactly-once 投递：采用“至少一次 + 幂等”，只保证修复在外部最多生效一次
- 不引入 Kafka 和 Kubernetes

**约束**

- 沿用现有 Java 17 / Spring Boot 代码库和单实例 PostgreSQL 16，多节点用 docker compose 跑
- 时间：求职期间兼职，每段约 1 周；第一段没过关口，不开始第二段
- 本地只有一个模型后端，吞吐会被模型卡住。正确性实验先用固定延迟的桩模型跑通，再抽样用真实模型复验

## 现状

现有代码里，提交幂等和修复幂等已经做对了；缺的是“谁在跑、跑到哪”的持久化记录，所以运行无法被别的节点接手。（依据 main 分支，2026-11-28）

| 部分 | 现在的实现 | 放到多节点下的问题 |
| --- | --- | --- |
| 执行 | `SupportRunService` 里 1 个线程的 `ThreadPoolExecutor`，容量 8 的 `ArrayBlockingQueue`，满了用 `AbortPolicy` 拒绝 | 队列在内存里，崩溃即丢；只能单机 |
| 运行状态 | `support_run.status`：PENDING → RUNNING → COMPLETED / FAILED / INTERRUPTED，`start()` 用 `WHERE status='PENDING'` 条件更新 | 没有执行者和进度记录，崩溃后无人接手 |
| 提交幂等 | `UNIQUE(actor_id, case_id, request_key)` | 可直接复用 |
| 证据与事件 | `support_evidence` 快照（每次工具调用单独写入一条）、`support_run_event` 事件日志 | 可作为检查点的基础 |
| 取消 | 内存里的 `Sinks` 信号加 `SupportBudget` 标志 | 只对本 JVM 内的运行生效 |
| 超时 | 查询运行时把超过截止时间的标为 INTERRUPTED | 靠读触发，没人查就一直悬着 |
| 修复 | 另一人批准后，由发起人确认执行；执行事务重新校验权限、订阅版本和 15 分钟期限，直接写 ResolveOps 自己的合成订阅表。`support_action_operation.business_key` 唯一，订阅按 `version` 条件更新 | 已是幂等设计，但在同一个库的本地事务里完成，还没有“外部副作用”这个真正的分布式难点，也没有“订阅归谁管”的问题 |

## 总体架构

所有节点都是无状态的：运行、租约、检查点和修复 outbox 都存在 PostgreSQL 里，所以任何一个 worker 崩溃，别的节点都能从数据库里接着做。

```mermaid
flowchart TB
  api["API 节点 ×N<br/>提交（request_key 幂等）· 取消 · 审批与执行确认 · 429"]
  subgraph pg["PostgreSQL 16 · 唯一的状态来源"]
    direction LR
    run["support_run<br/>运行队列 + 租约"]
    step["support_run_step<br/>阶段检查点"]
    ev["support_evidence<br/>support_run_event"]
    op["support_action_operation<br/>修复 outbox（第二段）"]
  end
  worker["调查 worker ×N<br/>SKIP LOCKED 领取 · 每 10 秒续约"]
  exec["修复 executor ×N（第二段）<br/>领取已确认执行的修复"]
  model["模型后端<br/>Ollama 或固定延迟桩"]
  redis["Redis 令牌桶<br/>之后再做"]
  provider["模拟外部订阅服务（第二段）<br/>订阅的权威 · 按幂等 key 去重"]
  api -->|写入运行与取消标志| pg
  pg <-->|领取 · 续约 · 带 token 写入| worker
  pg <-->|领取 · 标记 VERIFIED| exec
  worker -->|调用| model
  worker -.->|取令牌| redis
  exec -->|带幂等 key 调用| provider
  classDef later stroke-dasharray: 5 5
  class redis later
```

worker 与数据库、executor 与外部服务之间都经过 Toxiproxy，故障注入实验就在这两条连接上制造分区和延迟。API 节点之间不直接通信，跨节点取消也是通过数据库里的标志完成的。修复 executor 和外部服务属于第二段，Redis 限流排在两段之后，图中用虚线表示。

## 数据模型

不新建队列表：`support_run` 本身就是队列，加上租约字段即可。第一段新增一张检查点表；第二段把修复操作表升级为 outbox，并让外部服务持有订阅状态。租约到期时间用数据库的 `now()` 计算；需要排出真实先后的时间（写入、领取、续约判断）用 `clock_timestamp()`。都不用 worker 本机时钟。

```sql
-- ===== 第一段 =====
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

-- 2. 阶段检查点：同一阶段只能提交一次
CREATE TABLE support_run_step (
  run_id       VARCHAR(64) NOT NULL REFERENCES support_run(id),
  step_key     VARCHAR(32) NOT NULL,  -- INVESTIGATE / FACTS / DECIDE
  lease_token  BIGINT      NOT NULL,  -- 提交时持有的租约
  output       JSONB       NOT NULL,  -- INVESTIGATE 的 output 登记本阶段采用的证据 id
  completed_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (run_id, step_key)
);
-- 证据随每次工具调用写入并带上当时的 token；事实只能引用 INVESTIGATE 检查点登记过的证据
ALTER TABLE support_evidence  ADD COLUMN lease_token BIGINT;
ALTER TABLE support_run_event ADD COLUMN lease_token BIGINT;  -- 包括领取时写的 CLAIMED 事件

-- ===== 第二段 =====
-- 3. 修复操作表升级为 outbox：发起人点击执行的事务里写入，由 executor 领取
ALTER TABLE support_action_operation
  ADD COLUMN delivery_state   VARCHAR(16) NOT NULL DEFAULT 'PENDING',
      -- PENDING → CALLING → APPLIED（外部已生效）→ VERIFIED（本地已同步），或 STALE（409）
  ADD COLUMN remote_version   BIGINT,      -- 外部服务返回的订阅版本
  ADD COLUMN next_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN lease_owner      VARCHAR(64),
  ADD COLUMN lease_token      BIGINT,
  ADD COLUMN lease_expires_at TIMESTAMPTZ;
-- 对外调用的 Idempotency-Key 直接用已有的 business_key

-- 4. 模拟外部订阅服务（独立进程、独立 schema），是订阅状态的权威
--    检查前提 version、改订阅、写账本在同一个事务里；同一个 key 的并发请求在主键上排队
CREATE TABLE provider_subscription (
  subscription_id VARCHAR(64) PRIMARY KEY,
  state           JSONB       NOT NULL,
  version         BIGINT      NOT NULL
);
CREATE TABLE provider_activation (
  idempotency_key VARCHAR(256) PRIMARY KEY,
  request_hash    CHAR(64)     NOT NULL,  -- 同一个 key 但请求内容不同：返回 422，不当作重放
  subscription_id VARCHAR(64)  NOT NULL,
  result_version  BIGINT       NOT NULL,  -- 重放时原样返回
  applied_at      TIMESTAMPTZ  NOT NULL DEFAULT now()
);
```

领取一个运行只需要一条 SQL。`FOR UPDATE SKIP LOCKED` 让多个 worker 同时领取时互不阻塞，也不会领到同一行。同一事务里再写一条带新 token 的 CLAIMED 事件：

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

之后 worker 的**每一次写入**（证据、事件、检查点、终态）和每一次续约，都先在同一事务里锁住运行行并校验租约：

```sql
SELECT 1 FROM support_run
WHERE id = :id
  AND lease_token = :token
  AND status = 'RUNNING'
  AND lease_expires_at > clock_timestamp()  -- 过期即视为失去租约，不论是否已被接手
FOR UPDATE;
```

查不到行，就说明租约已过期、已被别人接走，或者运行已被清扫器、取消结束，整个事务回滚。这里用 `clock_timestamp()` 而不是 `now()`，因为 `now()` 是事务开始的时间，不是加锁那一刻。事务只包住“校验 + 写入”这几条 SQL，模型调用期间不持有数据库事务。

## 关键流程

一个运行只有三种结局：完成、被取消或超时、重试次数用完。崩溃不是结局，只会让它回到“可领取”。

```mermaid
stateDiagram-v2
  state "租约已过期（等待其他 worker 领取）" as EXPIRED
  [*] --> PENDING
  PENDING --> RUNNING: 领取
  PENDING --> INTERRUPTED: 领取前取消
  RUNNING --> COMPLETED: 完成
  RUNNING --> INTERRUPTED: 取消或超时
  RUNNING --> EXPIRED: 崩溃 · 暂停 · 网络分区
  EXPIRED --> RUNNING: 其他 worker 接手，从检查点继续
  EXPIRED --> FAILED: 次数用完
  COMPLETED --> [*]
  INTERRUPTED --> [*]
  FAILED --> [*]
```

**第一段：运行的执行**

1. **提交**：API 插入 PENDING 运行（`request_key` 保证幂等）。未结束的运行超过全局上限时，返回 `429` 和 `Retry-After`。
2. **领取**：worker 执行上面的领取 SQL，拿到新的 `lease_token`，`attempt` 加 1，并在同一事务里写一条 CLAIMED 事件。
3. **续约**：心跳在独立线程里每 10 秒执行一次，条件和写入校验相同，顺便读回 `cancel_requested` 以及是否已过截止时间（清扫器不动持有有效租约的运行，超时要由 worker 自己发现）。续约失败就立刻停下，不再写任何东西。
4. **调查（INVESTIGATE）**：模型每调用一次工具，证据就在一个带租约校验的小事务里写入一条，带上当前 token。调查结束时提交 INVESTIGATE 检查点，登记本次采用的证据 id。
5. **事实与判定（FACTS → DECIDE）**：事实只能引用 INVESTIGATE 检查点登记过的证据；后端规则判定并校验。每个阶段的产出和检查点在同一个带租约校验的事务里提交，DECIDE 的校验再加上 `NOT cancel_requested`。
6. **接手**：新 worker 先读 `support_run_step`，跳过已提交的阶段。INVESTIGATE 没提交，就从头重做调查；上一个 worker 留下的半截证据没有登记进检查点，不会被引用。
7. **主动释放**：可预期的失败（模型返回 5xx、工具报错）不必等租约过期。在带租约校验的事务里写入 `last_error`，把 `lease_expires_at` 设为 `now()`；下次最早何时被领取，由领取时设好的退避时间决定。只有 `kill -9` 这类崩溃才靠租约过期兜底。
8. **结束**：DECIDE 提交时写入终态。清扫器每 30 秒扫一次：次数用完的记 FAILED；超过截止时间或已取消、且租约已过期的记 INTERRUPTED。
9. **取消**：任何 API 节点把 `cancel_requested` 置为 true。还没被领取的运行直接记 INTERRUPTED；运行中的，由 worker 在下次心跳或阶段边界看到后停下。

**第二段：修复的执行**

1. **确认执行**：另一人批准后，发起人点击执行。这个事务沿用现有的重新校验（权限、订阅版本、15 分钟期限），通过后写入一条 `delivery_state = 'PENDING'` 的 outbox 记录，不再在请求线程里直接改订阅。
2. **调用外部服务**：executor 用同样的租约方式领取，把状态改为 CALLING，以 `business_key` 作为 Idempotency-Key 调用外部服务，并带上确认执行时看到的订阅 version 作为前提条件。
3. **外部判定**：外部服务在一个事务里检查前提 version、改订阅、写账本，返回新的 version。version 已经变了就返回 409，操作记为 STALE 并退回人工复核，不再重试。
4. **本地同步**：拿到成功响应后先记为 APPLIED 并保存 `remote_version`，再更新本地订阅投影：只在 `remote_version` 比本地新时覆盖，最后记为 VERIFIED。
5. **结果未知**：调用超时或 executor 崩溃时，记录停在 CALLING 或 APPLIED。租约过期后它会被重新领取，用同一个 key 重试；外部服务原样返回第一次的结果和 version，流程从本地同步继续。

## 正确性

系统承诺五条不变量，每条都由数据库约束或带条件的更新保证，不依赖 worker“自觉”。实验结束、队列排空后，由检查器用 SQL 逐条核对。I5 属于第二段。

| 不变量 | 靠什么保证 | 检查器怎么验证 |
| --- | --- | --- |
| I1 已提交的运行不会因 worker 崩溃而从数据库中消失 | 运行在提交事务里落库；租约到期后任何 worker 都能重新领取 | 每个提交过的 `request_key` 都对应一个运行 |
| I2 在数据库和 worker 恢复可用的前提下，每个运行最终进入终态 | `attempt` 上限、截止时间和清扫器：次数用完记 FAILED，超时或取消记 INTERRUPTED | 队列排空后，没有处于 PENDING / RUNNING 的运行，每个运行都有终态和 `finished_at` |
| I3 每个修复在外部最多生效一次 | 外部服务按 Idempotency-Key 去重，账本和订阅在同一事务里；同 key 不同内容返回 422 | `provider_activation` 里每个提案最多一行 |
| I4 失去租约的 worker 写不进任何数据（过期即算失去，不论是否已被接手） | 每次写入和续约都锁行校验 token、状态和到期时间 | 每条证据、事件、检查点的 `lease_token`，都等于写入时刻之前最近一条 CLAIMED 事件的 token；两边时间都用 `clock_timestamp()` 记录 |
| I5 外部已生效的修复最终会同步到本地 | 停在 CALLING / APPLIED 的记录会被重新领取并重试；本地投影只按 `remote_version` 单调前进 | 队列排空后，每条账本记录都对应一条 VERIFIED 操作，本地订阅版本等于外部版本 |

**为什么 fencing 是必须的**：一个 worker 可能因为长 GC、被 `SIGSTOP` 暂停或网络分区，比租约多卡住几十秒。这段时间里别的 worker 可能已经接手，也可能还没有。它恢复后并不知道自己失去了租约，只有数据库层的校验能拦住它的写入。

**边界情况**

- **调查中途崩溃**：已经写入的证据留在库里，但没有登记进 INVESTIGATE 检查点，接手者重做调查时不会引用它们；工具都是只读的，重做安全。
- **模型输出不确定**：阶段提交前崩溃就重新生成一次；一旦提交，接手者只读检查点，不再调用模型。
- **租约过期却没人接手**：旧 worker 手里的 token 仍和数据库里的相等。所以校验同时要求 `status = 'RUNNING'` 和租约未过期：不论运行已被清扫器或取消结束，还是仅仅租约过期，它恢复后的写入和续约都会被拒。DECIDE 再加 `NOT cancel_requested`，取消之后不会再产生修复提案。
- **外部调用超时、结果未知**：用同一个 Idempotency-Key 重试；外部服务已生效就返回原结果和原 version。
- **外部已生效、本地没同步**：executor 在记为 APPLIED 之前或之后崩溃，记录都会被重新领取；重试拿到原结果后继续本地同步。本地投影只在外部版本更新时才覆盖，所以重复同步无害。
- **确认执行后订阅被改过**：外部服务按前提 version 返回 409，操作记为 STALE 退回人工，不会在过期的判断上执行修复。
- **重复提交**：已有的 `request_key` 唯一约束返回同一个运行。
- **毒任务（每次都崩）**：达到 `max_attempts` 后记 FAILED 并写入 `last_error`，不会无限重试。

## 流量控制

限流和背压只影响快慢，不影响正确性。第一段只做全局背压和 worker 自我保护，其余放到两段之后。

- **队列背压（第一段）**：API 提交前统计未结束的运行数，超过全局上限就返回 `429` 和 `Retry-After`，取代现在内存队列的 `AbortPolicy`。两个 API 节点同时计数时可能略微超出上限，作为软限制可以接受。
- **worker 自我保护（第一段）**：每个 worker 进程有固定的并发上限，本地没有空位时不去领取新任务，把任务留给其他节点。
- **唤醒（第一段）**：空闲时每 1–2 秒轮询一次。可以加 PostgreSQL 的 `LISTEN/NOTIFY` 缩短取任务延迟，但不依赖它，通知丢了也会被下一次轮询捕到。
- **按租户背压（之后）**：在全局上限之外按租户再加一层，防止一个客户刷满队列、拖慢所有人。
- **模型限流（之后）**：所有 worker 共享一个 Redis 令牌桶，用 Lua 脚本原子地取令牌；取不到就等待，等待期间照常心跳。Redis 挂掉时退化为每个 worker 自己限流，不变量照样成立。

## 故障注入与评估

每个实验都是“批量提交 → 注入故障 → 等队列排空 → 检查器核对不变量”。任何一条不变量被破坏，该实验就算失败，并保留现场数据库供排查。

| 实验 | 阶段 | 注入的故障 | 主要验证 |
| --- | --- | --- | --- |
| E1 随机杀进程 | 第一段 | 运行中随机 `kill -9` worker（工具调用中、模型调用中、提交前后） | I1、I2；崩溃后多久恢复 |
| E2 僵尸 worker | 第一段 | `SIGSTOP` 暂停 worker 超过租约，接手发生后再 `SIGCONT` | I4：旧 worker 的写入全部被拒 |
| E2b 过期但没人接手 | 第一段 | 只运行一个 worker，暂停到租约过期后恢复 | I4：恢复后的写入和续约都被拒，运行靠重新领取或清扫收尾 |
| E5 重复与取消 | 第一段 | 同一 `request_key` 重复提交；运行中从另一个 API 节点发取消 | 一次提交只产生一个运行；取消跨节点生效 |
| E4 结果未知的外部调用 | 第二段 | 外部服务生效后故意不回响应；executor 在调用前后随机崩溃 | I3、I5 |
| E4b 确认执行后订阅被改 | 第二段 | 确认执行之后、executor 调用之前，直接修改外部订阅 | 返回 409，操作记为 STALE，订阅没有被修复改写 |
| E3 网络分区 | 之后 | 用 Toxiproxy 切断或拖慢 worker 与数据库之间的连接 | I1、I4 |
| E6 扩展性 | 之后 | 无故障；worker 数依次为 1、2、4、8，桩模型固定延迟 | 吞吐和 p95 延迟随 worker 数的变化 |
| E7 数据库重启 | 之后 | 运行中重启 PostgreSQL 容器，包括有事务正在 COMMIT 的时刻 | I1–I5；worker 遇到连接错误就放弃租约，重连后重新领取 |

**记录的指标**：崩溃后从租约到期到任务重新开始的时间；重做的阶段占比；每个运行的模型调用次数；被 fencing 拒绝的写入次数；租约被判过期、但原 worker 其实还活着的次数（误判，用来调租约时长）。做 E6 时再加上每分钟完成的运行数和端到端 p50 / p95 延迟。

**两个诚实性规则**

- 正确性实验先用桩模型跑通，再抽样用真实模型复验；E6 只用桩模型，因为本地只有一个模型后端，真实模型会把吞吐卡在模型上。报告和简历里都要写明这一点。
- 实验脚本、随机种子和原始结果全部提交到仓库，和 v2 评估的做法一致。

## 里程碑与工作量

先做第一段：它结束时就要能跑通 E1、E2、E2b 和 E5，这是整个项目成立的前提。第二段建立在第一段的租约机制上，executor 直接复用。

| 阶段 | 内容 | 关口 |
| --- | --- | --- |
| 第一段 · 约 1 周：持久队列与租约 | 领取 SQL、心跳、fencing；清扫器与主动释放；跨节点取消、429 背压；证据带 token，接手后重做调查 | E1、E2、E2b、E5 通过：不丢任务，旧 worker 写不进 |
| 第二段 · 约 1 周：确认执行后的修复 outbox | 点击执行的事务写 outbox；外部服务作为订阅的权威；同 key 重试，本地投影同步；README 写入实测结果 | E4、E4b 通过：外部最多生效一次 |
| 之后：按需再做 | Redis 模型限流；E3 分区、E6 扩展性；E7 数据库重启；按租户背压；Kafka 版本 | 无 |

关口没过就不进入下一段。时间不够时，两段之后的内容全部可以不做，但不降低前两段正确性实验的标准。

## 风险、备选方案与待定问题

先用 PostgreSQL 把正确性做扎实，Kafka 留到以后；最大的风险是范围膨胀，而不是技术本身。

| 方案 | 优点 | 代价 | 结论 |
| --- | --- | --- | --- |
| PostgreSQL 队列（本设计） | 队列和业务数据在同一个事务里，正确性最容易说清；不增加组件 | 吞吐上限较低，但本项目单次运行是秒级，远达不到瓶颈 | 第一版采用 |
| Kafka | 按租户分区保证顺序；能讲 consumer group、rebalance、offset 提交这些常见面试点 | 需要 outbox 把消息发出去；rebalance 时的重复消费仍要靠幂等；多一个要运维的组件 | 以后可选 |
| Temporal 一类的持久化执行框架 | 重试、检查点、超时都开箱即用 | 核心难点都被框架藏起来，项目就体现不出对这些问题的理解 | 不采用；README 里写一段对比 |

**风险**

- **范围膨胀**：按段交付，第一段结束时就要有能跑的 E1。
- **模型拖慢实验**：正确性实验先全部用桩模型跑通，再抽样用真实模型复验。
- **订阅的权威换了位置（第二段）**：现有修复直接写本地合成订阅表，改造后外部服务持有订阅，本地表变成投影。修复相关的测试和 `REPAIR.md` 要一起改。
- **单点 PostgreSQL**：数据库本身挂掉不在本次容错范围内，报告里写明；数据库重启实验（E7）排在两段之后。以后若换成异步复制的高可用集群，切换可能让序列回退、重复发出同一个 lease_token，到时 fencing 还要比较 lease_owner，或改用随机的 claim_id。

**已定的问题**

- 修复保留“发起人确认执行”：由点击执行的事务写 outbox，不改变现有的人工控制承诺。
- 检查点做阶段级：证据随工具调用逐条写入，靠“事实只能引用检查点登记过的证据”处理调查中途崩溃。
- 外部服务是订阅状态的权威，本地按 `remote_version` 单调同步。

**待定问题**

- 租约 30 秒、心跳 10 秒是初始值，由 E1 / E2 的恢复时间和误判率来调。
