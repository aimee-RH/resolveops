# ResolveOps 求职项目说明

ResolveOps 面向处理 SaaS 客户故障的支持工程师。它扩展 Ragent，读取订阅、付款和 API 拒绝日志，检索操作手册，把诊断与当次证据关联起来。订阅修复经过另一名审批人确认，再由后端核验权限、资源版本和业务条件后事务执行。

## 项目中的工作

| 实现 | 为什么需要 | 面试可以追到哪里 |
|---|---|---|
| 租户权限与工单范围 | 支持人员只能调查被授权客户的资源 | 身份从登录上下文取得，每次工具调用复核范围；跨租户访问返回相同的不可用响应 |
| 有预算的工具与证据存储 | 工具调用有范围、时限和调用次数，诊断引用能对应具体记录 | 工具参数、运行状态、不可变快照、来源和内容哈希 |
| 服务端业务判定与审批修复 | 付款记录、失败事件和登记手册共同决定是否可以提出修复 | 独立审批人、预期版本、幂等操作、事务更新、审计与核验回执 |
| 可复评的 Python harness | 模型和规则变更需要可比较的结果 | 固定案例、配对输入、逐次输出、评分条件、失败归因与耗时 |

Ragent 提供原有认证、模型客户端、AgentScope 运行时、知识检索和聊天界面。上述工单数据、调查范围、证据与业务规则、审批修复和评测是 ResolveOps 的扩展。实现由 AI 协助完成，项目所有者需要复现和解释关键路径。[贡献边界](CONTRIBUTIONS.md)

## 英文简历版本

**ResolveOps — SaaS Support Agent Harness**

Java · Spring Boot · React / TypeScript · PostgreSQL / pgvector · Python

- Extended Ragent with a tenant-scoped SaaS support agent for subscription activation and API authorization incidents, combining bounded business tools, indexed runbooks, and immutable evidence snapshots.
- Implemented approval-gated subscription repair with separate requester and reviewer roles, resource-version checks, idempotent receipts, and atomic PostgreSQL updates and audit events.
- Built a paired Python evaluation harness with ablations, pass^k and Wilson intervals; on 76 held-out synthetic cases with five trials each, a model given the same rules in its prompt still recommended policy-violating repairs in 26% of trials at 70B scale (43% at 3B), against 0 in 1,900 trials across four models for backend-owned decisions.

## 数字的范围

第三条来自诊断阶段的 v2 配对实验：76 个分层留出合成案例各重复五次，各组使用同一模型和相同证据。Llama 3.2 3B 温度 0 下，基线违规修复建议为 162/380（43%），ResolveOps 为 0/380；加上温度 0.7、Qwen3 4B、Qwen3 32B 和 Llama 3.3 70B 四次运行，ResolveOps 共 1900 次试验均为 0。基线换成大模型后仍有违规修复建议：Qwen3 32B 为 56%，Llama 3.3 70B 为 26%。ResolveOps 的全部条件通过率随模型变化：Llama 3.2 3B 温度 0、Qwen3 32B、Llama 3.3 70B 为 100%，Llama 3.2 3B 温度 0.7 为 95%，Qwen3 4B 为 78%。ResolveOps 的订阅事实生成经过模型和引用检查，API 诊断使用后端规则；黄金标签来自同一套书面规则。它证明这套证据与规则在固定合成案例上的表现，真实工单规模、用户节省时间和生产效果仍待测量。[v2 方法与原始记录](EVALUATION_V2.md) · [v1（12 例）](EVALUATION.md)

当前面向 SaaS 的用例和接口使用合成数据。Salesforce / Snowflake 的真实连接器尚待实现。通用聊天走 Ragent 的知识问答流程，工单调查及审批在 Support workbench 中完成。聊天自然语言到工单执行的连接仍待实现。

## 90 秒项目讲述

我基于 Ragent 做了一个 SaaS 支持工单系统。支持工程师经常需要在客户报告、付款记录、订阅状态和操作手册之间来回核对。我实现了限定租户和工单范围的调查工具，把每次读取保留为证据，再让模型生成有来源的事实，由后端规则判断下一步。

例如客户已经付款，但订阅开通失败。系统先收集付款和失败事件，再核对登记过的手册。满足条件时，操作员可以提交修复提案，由另一名有权限的人员审批。执行时再次检查权限和版本，用幂等键与 PostgreSQL 事务保证修复、回执和审计一致。

我还实现了 Python 评测流程，把模型直接生成诊断与 ResolveOps 在同一组证据上配对比较。在 76 个固定合成案例、每案例五次的实验中，小模型基线的违规修复建议为 43%，换成 70B 的模型仍有 26%，ResolveOps 在四个模型共 1900 次试验中为 0。这个结果衡量本地诊断阶段，真实客服收益还需要用户验证。
