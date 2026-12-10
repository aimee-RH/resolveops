# 在 PACE 上跑 v2 评测

这些脚本把 [EVALUATION_V2.md](../../../docs/resolveops/EVALUATION_V2.md) 的第 3–6 步搬到 PACE 的 GPU 节点上运行。所有工具（Java 17、Maven、PostgreSQL 17、Ollama 和两个模型）都装在你的用户目录里，不需要管理员权限，也不需要 Docker。

## 1. 拉代码（登录节点）

```bash
cd ~/resolveops            # 你的仓库目录
git fetch origin && git checkout eval-v2 && git pull
```

## 2. 一次性准备环境（登录节点，约 15–30 分钟）

```bash
module load anaconda3      # 如果 conda 已经可用可以跳过
bash scripts/resolveops/pace/setup.sh
```

会下载大约 8 GB 到 `~/scratch/resolveops-env`（没有 scratch 时放在 `~/resolveops-env`），包括 conda 环境、Ollama 0.40.13、llama3.2:3b 和 qwen3:4b，并尝试预下载 Maven 依赖。最后会跑 Python 单元测试和数据集冻结检查。重复运行是安全的，已完成的部分会跳过。

## 3. 提交评测作业

```bash
sbatch scripts/resolveops/pace/eval.sbatch
squeue -u $USER                       # 查看排队和运行状态
tail -f resolveops-eval-<作业号>.log   # 查看进度
```

默认按顺序跑四步，每步写入 `eval/results/` 下的一个目录：

| 步骤 | 目录 | 内容 |
|---|---|---|
| `dev` | `v2-dev-pace` | 开发集冒烟测试，8 例 × 1 次 |
| `t0` | `v2-llama-t0` | 正式留出集，四组，温度 0 |
| `t07` | `v2-llama-t07` | 温度 0.7，测稳定性 |
| `qwen` | `v2-qwen-t0` | 换 qwen3:4b |

只跑一部分或改次数：

```bash
ROPS_STEPS=dev,t0 ROPS_TRIALS=3 sbatch scripts/resolveops/pace/eval.sbatch
```

变量写在 `sbatch` 前面即可，作业会继承提交时的环境。不要写成 `--export=ALL,ROPS_STEPS=dev,t0`：`--export` 用逗号分隔变量，`t0` 会被当成另一个变量名。

作业超时或失败后直接重新提交即可：已经有 `report.json` 的步骤会跳过；没跑完的目录会改名为 `*.partial-<时间>` 保留，然后重跑。

如果集群要求指定分区或 QOS（`sbatch` 报 `invalid partition` 或 `QOSMaxWallDurationPerJobLimit`），在命令里加上，例如 `sbatch -p <分区> -q <qos> ...`，或把 `-t` 改短。

## 换更大的模型

评测把 `--model` 原样传给 Ollama，所以任何 Ollama 模型都可以跑，不需要改 Java 或 Python 代码。分两步：

```bash
# 登录节点：下载权重并登记别名（生成参数与默认两个模型相同）
bash scripts/resolveops/pace/pull-model.sh llama3.3:70b    # 约 43 GB，别名 resolveops-llama3.3:70b
bash scripts/resolveops/pace/pull-model.sh qwen3:32b       # 约 20 GB，别名 resolveops-qwen3:32b

# 提交：一个模型一个步骤，结果写入 eval/results/v2-llama3.3-70b-t0 等目录
ROPS_STEPS=model:resolveops-qwen3:32b sbatch scripts/resolveops/pace/eval.sbatch
ROPS_STEPS=model:resolveops-llama3.3:70b sbatch --mem=64G --gres=gpu:H100:1 scripts/resolveops/pace/eval.sbatch
```

这一步跑留出集 76 例，`baseline`、`validated`、`resolveops` 三组，温度 0，与 `qwen` 步骤的设置相同，结果可以直接并入 EVALUATION_V2.md 的汇总表。

- **显存**：70B 的 4-bit 权重加 8K 上下文需要约 45–50 GB 显存，要用 80 GB 的 H100 或 A100。作业会先加载模型并检查是否全部在 GPU 上；放不下时立即退出，不会产生一批超时的失败记录。GPU 型号的写法因集群而异，用 `sinfo -o "%P %G"` 查看。
- **内存和磁盘**：70B 建议 `--mem=64G`。权重放在 `~/scratch/resolveops-env/ollama-models`，下载前用 `pace-quota` 确认 scratch 空间。
- **耗时**：5 次重复约 650 次模型调用（基线 380 次，ResolveOps 的订阅案例 270 次；API 案例在 ResolveOps 组不调用模型）。先用 `ROPS_TRIALS=1` 跑一遍估算单次耗时，结果写入带 `-n1` 后缀的目录，不影响正式运行；再决定完整的 5 次是否能在 `-t` 的时限内跑完。一个步骤超时后会从头重跑。
- **选型**：`llama3.3:70b` 与 `qwen3:32b` 分别和已有的 Llama 3.2 3B、Qwen3 4B 同系列，对比时只有模型规模不同。

## 4. 取回结果

每步的 `report.md` 可以直接贴进文档。在 VS Code 里右键 `eval/results/v2-llama-t0/report.md` 下载，或在 Mac 上：

```bash
scp -r login-ice.pace.gatech.edu:resolveops/eval/results/v2-* eval/results/
```

## 细节

- 家目录配额很小。Maven 缓存放在 `~/scratch/resolveops-env/maven`，不占家目录；作业开始时会先试写 200 MB，空间不够就立即退出，避免出现“只写了几行就停、Maven 却报成功”的情况。用 `pace-quota` 查看用量。

- PostgreSQL 在作业节点的本地临时目录里新建，监听 `127.0.0.1:55434`，用户名和密码都是 `postgres`（与评测代码一致），作业结束即删除。
- Ollama 监听 `127.0.0.1:11434`（评测代码固定使用这个地址）。如果节点上这两个端口已被别人占用，作业会立即退出并提示重新提交。
- 登录节点限制单个用户的内存，完整编译可能被系统杀掉（日志里出现 `Killed`），所以第 2 步的 Maven 预下载只是尽力而为。作业开始时会在计算节点上联网编译一次并下载所有 Maven 依赖，之后各步以离线模式运行。如果计算节点不能联网，这一步会失败并给出提示。
- 作业日志开头会打印 GPU 型号和 Ollama 检测到的计算设备；如果出现 `no compatible GPUs`，说明在用 CPU，会慢很多。
