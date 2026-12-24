# PD / KV Cache Calculator

一个纯前端的离线小工具，用来做 LLM 推理部署的容量速算：

1. 输入模型结构，计算 **KV Cache size**（GQA / MQA / MLA）；
2. 输入 GPU 显存、节点 GPU 数、TP/PP，检查权重 + KV + 运行时开销能否放下；
3. 估算单实例在平均长度和 max context 下的 **KV 容量上限**与 **有效并发**；
4. 输入 P/D 单实例实测吞吐 `C_P`、`C_D`，计算 P:D 配比、实例数、GPU/节点需求；
5. 估算 prompt KV 传输时间；
6. **Little's Law**：从 R、TTFT、TPOT 估算在途请求、解码并发和 KV 需求；
7. **网络 / NIC / NUMA**：RDMA 网卡带宽、节点带宽、PD/Store NIC 隔离、oversubscription、NUMA 跨域惩罚；
8. **KV Store 放置策略**：随机分配 vs local-first 确定性溢出的默认命中节点数、故障半径和远程流量对比。
9. 预置 **2026 年新模型**：Kimi-K3.1-Pro（KDA/DSA/MLA）、GLM-5.3、GLM-5.4（API-only 近似）、DeepSeek-V4.1-Flash-1017（shared KV / FP4）。

## 使用

直接用浏览器打开 [index.html](index.html)，不需要安装依赖、不需要启动服务。

页面默认加载一个可编辑示例：

- 模型：Llama-3.1-70B-Instruct，BF16，TP=8，H200 141GB × 8/节点，共 10 节点；
- 输入/输出：2K / 500 tokens；
- 示例 P/D 吞吐：20,000 input tokens/s、2,000 output tokens/s；
- 网络：8×400Gb/s NIC、85% 效率、4 张专用 Store NIC、2 个 NUMA domain。

这些数字只是演示；点击 **加载示例** 会恢复它们。真实部署请替换成你在目标并发和 SLO 下用 vLLM benchmark 测到的值。

### 输入模型 config.json

支持直接选择 Hugging Face 风格的 `config.json`，会自动识别：

- `num_hidden_layers`、`num_attention_heads`、`num_key_value_heads`；
- `head_dim` 或由 `hidden_size / num_attention_heads` 推导；
- `max_position_embeddings` / `max_seq_len` 等上下文长度字段；
- `kv_lora_rank`、`qk_rope_head_dim`（MLA，例如 DeepSeek）；
- `torch_dtype` / `dtype`；
- `text_config` 嵌套结构（多模态 checkpoint）。

**`config.json` 通常不包含总参数量**，导入后需要手动填写 `总参数量 (B)`，否则权重显存无法计算。

### 预置的 2026 模型与近似口径

| 预设 | 总参数 | KV 口径 | 说明 |
| --- | --- | --- | --- |
| Kimi-K3 | 2.8T，104B 激活 | 24 层 gated MLA + 69 层 KDA 固定状态 | 没有 DSA indexer；BF16 KV；MXFP4 权重近似 |
| Kimi-K3.1-Pro | 2.8T，104B 激活 | 24 层 gated DSA/MLA + FP8 indexer + 69 层 KDA 固定状态 | KDA state 约 449 MB/序列；按 MXFP4 权重近似 |
| GLM-5.3 | 753B，约 40B 激活 | 78 层 MLA + 21 层独立 DSA indexer | 57 层共享 indexer 不重复分配；权重按 FP8 |
| GLM-5.4 | 约 750B，API-only | GLM-5.3 基座 + 28 层循环第二遍的 128-token 局部窗口 | **官方未开放权重/config，预设为近似** |
| DeepSeek-V4.1-Flash-1017 | 552B MoE | 4 个共享 KV source layer，压缩比 2/2/2/1，FP4 group-16 + MXFP4 indexer，约 890 B/token | 默认不含 SWA cache；使用 KV 直接 override，改精度/SWA 时需手动调整 |

这些新模型的公开权重/配置来自 Hugging Face 模型卡和 KVCache.AI 的 2026 模型目录；GLM-5.4 目前只有 API，没有任何公开权重或 config，因此它只能作为数量级估算，不能当作官方部署参数。相关来源见文末。

Kimi-K3.1-Pro、GLM-5.3 和 DeepSeek-V4.1-Flash-1017 在 32K tokens、单副本、各自默认精度下的 KV payload 已与 KVCache.AI Calculator 对齐（Kimi 的 KDA 固定状态、GLM 的 21 层独立 indexer、DeepSeek 的 shared KV source 均已纳入）。

## 计算口径

### 权重 / TP/PP

```text
权重显存 = 总参数量 × 每参数字节
每卡权重 = 权重显存 / 有效权重切分因子
自动：有效权重切分因子 = TP × PP
```

MoE 模型的权重显存使用**全部专家参数**；`EP/EPLB` 没有在自动模式中精确建模，因此提供“有效权重切分因子”手动覆盖：

- Dense TP/PP：默认 `TP × PP`；
- Wide-EP / DP-attention / 自定义切分：填你实际部署下的有效权重切分因子，例如 EP group 大小或你算出的等效值；
- 这不是完整的 MoE 模拟器，仍需要结合 EP/EPLB 和压测。

### KV

标准 GQA / MQA / MHA：

```text
KV/token = 2 × 全注意力层数 × KV heads × head_dim × KV 精度字节
```

MLA（例如 DeepSeek）：

```text
KV/token = 全注意力层数 × (kv_lora_rank + qk_rope_head_dim) × KV 精度字节
```

逻辑 payload 口径参考 KVCache.AI 的 KV Cache Size Calculator：**不含模型权重、分页/块分配 padding 和临时运行时 buffer**。本工具额外提供 `KV 分页/碎片开销 (%)`，用于把逻辑 KV 转成规划 KV。

### 固定每序列状态 / 混合注意力窗口

部分新模型不是简单的“KV 随 token 线性增长”：

- Kimi K3.1 的 KDA 线性注意力有固定每序列状态（约 449 MB/序列），不随上下文长度增长；
- GLM-5.4 的 loop 第二遍只增加 128-token 局部滑窗，而不是第二份完整上下文 KV；
- DSA/MLA 的 indexer cache 可以作为额外 per-token bytes 近似。

高级区新增：

```text
固定状态 bytes / 序列     # 例如 KDA state
固定状态复制因子          # 0 = 跟随 KV 复制因子；KDA = 1
固定窗口层数 / tokens     # 例如 GLM-5.4 的 28 × 128
```

计算并发时，每个请求占用：

```text
每请求 KV = per-token KV × 上下文 tokens + 固定状态/窗口 bytes × 固定复制因子
```

固定状态会让“并发 × 上下文长度”的关系变成非线性；预设自动填充这些字段，导入自定义 config 时需要手动补充。

#### KV 复制

一个请求的 KV 不总是能被 TP 均匀切开：

- GQA：`KV复制因子 = max(1, TP / KV heads)`（自动）；
- MLA：自动假设 latent KV 在 TP 间复制，`复制因子 = TP`；
- 如果使用 attention DP / wide-EP，可用高级字段手动覆盖。

单实例的有效并发（受 KV 限制）：

```text
KV 容量上限(平均) = 可用 KV 总量 / (KV/token × (I+O) × KV复制因子 × (1 + 分页开销))
有效并发 = min(KV 容量上限, max_num_seqs)
```

> 注意：旧版本把“每请求 KV”当成随 TP×PP 完全切分，这会高估 TP > KV heads、MLA、attention DP 等场景的并发；现在已加复制因子和手动覆盖。

### TP/PP 显存可行性（近似）

```text
每卡权重 ≈ 总权重 / 有效权重切分因子
单实例 KV 容量 ≈ (单卡显存 × 利用率 - 每卡权重 - 运行时/激活预留) × TP × PP
```

这个模型对 GQA dense 最直观；对 MLA、MoE、wide-EP、DP-attention、跨节点 PP 仍是容量近似。生产部署请以 vLLM 启动日志中的 KV cache 大小、实际压测和 EP/EPLB 规划为准。

### P/D 配比

设：

- `R`：请求速率（req/s）；
- `I`：平均输入 tokens；
- `O`：平均输出 tokens；
- `C_P`：一个 P 实例在目标并发和 TTFT SLO 下的 input tokens/s；
- `C_D`：一个 D 实例在目标并发和 TPOT SLO 下的 output tokens/s。

则：

```text
P 实例需求 = R × I / C_P
D 实例需求 = R × O / C_D
P : D = (I / C_P) : (O / C_D)
```

工具会乘以 `1 + 额外冗余%`，然后把连续需求向上取整成实例数，按角色分别换成节点数（P 节点 + D 节点，不假设混部）。

默认示例（I=2000、O=500、C_P=20000、C_D=2000）中，`I/C_P = 0.100`、`O/C_D = 0.250`，所以连续 `P:D = 28.6% : 71.4% ≈ 3:7`。这完全来自这对示例吞吐和 I/O，不是模型默认配比。若你实际部署得到 P:D=7:3，说明你的 `C_P/C_D`、I/O 或 P/D 并行配置不同；在 I/O=4:1 时，7:3 需要 `C_P/C_D ≈ 1.71`，而不是示例的 10。

连续需求比、含冗余取整后的实例数和节点数是三个不同的量：例如默认场景连续需求约 3:7，但 P 实例需求 1.2 取整为 2、D 为 3，实例/节点比会变成 2:3。拓扑卡片按取整后的 P/D 实例数生成，并在图上标注了这一假设。

如果 7:3 是**节点数**：在 P/D 同构、每节点实例 GPU 数相同、余量/取整影响可忽略时，节点比会接近连续需求比。因此 I/O=4:1 时，7:3 节点比同样要求 `C_P/C_D ≈ 1.71`；如果 P/D 使用不同 TP/PP 或每节点实例数不同，则要先按各自的实例 GPU 数把节点比换算成实例需求比，不能直接套 `C_P/C_D` 公式。

**工具不会自动猜测 C_P/C_D**，因为这两个值随 TP/PP、batch、prefix 命中率、vLLM 版本、GPU 和网络变化；必须用目标配置压测。若 P、D 使用不同 TP/PP，需要分别测吞吐、分别计算资源；当前版本默认 P/D 使用相同 TP×PP。

大模型实际部署常见 P/D 异构布局。例如 vLLM 的 Kimi K3.1 Pro 方案里 prefill 使用 TP8+DCP8，decode 使用 TP16+DCP16 或 DP8×(TP4+DCP4)；此时 P:D 的实例比、节点比和 GPU 比不能用本页的单实例配置直接类比。本工具的 P/D 配比公式仍然成立，但要先把 P、D 各自的实测 `C_P`/`C_D` 和并行资源配置分别填对；当前页面尚未支持 P/D 两套并行配置的独立输入。

### KV transfer

```text
KV transfer 时间 ≈ KV/token × 平均输入 token / 有效带宽
```

它会计入 TTFT。如果它接近或超过 prefill 计算时间，PD 分离的收益可能被网络抵消。

### Little's Law

```text
W = TTFT + O × TPOT
L = R × W
Prefill 在途请求 ≈ R × TTFT
Decode 在途序列 ≈ R × O × TPOT
```

- `L` 是平均在途请求数；Little's Law 在稳定系统里成立；
- 解码在途序列需要持有 KV，因此还要和 D 池的 KV 容量、`max_num_seqs` 对齐；
- 这是无排队理想值；TTFT/TPOT 是压测值或目标值，不包含排队等待。

### 网络 / NIC / NUMA

```text
单 NIC 有效带宽 = NIC 速率(Gb/s) / 8 × 效率
每节点总带宽 = NIC 数 × 单 NIC 有效带宽
PD 可用带宽/节点 = (总 NIC - 专用 Store NIC) × 单 NIC 有效带宽
```

- `专用 Store NIC = 0` 表示 PD/Store 共享 NIC：
  - PD 可用带宽按 `总带宽 - Store 实测流量` 保守估计；
- `专用 Store NIC > 0` 表示独立 NIC：
  - PD 和 Store 带宽互不扣减，对应“独立 NIC + 独立 Transfer Engine”的故障隔离思路；
- 实例带宽 = 每 GPU 带宽 × 实例 GPU 数；
- 实例跨越多个 NUMA domain 时，按配置的惩罚比例折算；
- 应用整体 fabric oversubscription 因子做进一步折减；
- 仍会检查 TP 是否跨 NVLink domain，并提示 NIC/GPU/NUMA 划分不一致。

实际 NIC-GPU 亲和性、rail/plane 和 ToR/leaf 拓扑会显著影响结果，请用 `nvidia-smi topo -m`、`ibdev2netdev` 等真实拓扑核对。该工具还**没有**模拟 Transfer Engine 超时、HiCache 熔断和单节点故障后的自动降级，只从带宽/故障隔离角度给出规划。

### KV Store 放置策略 / 故障半径

对比两种简化策略（默认单副本）：

```text
随机分配：
  期望命中节点数 ≈ N × (1 - (1 - 1/N)^B)
  k 个节点失效时请求受影响比例 ≈ 1 - ((N - k)/N)^B
  远程流量占比 ≈ (N - 1) / N

local-first 确定性溢出：
  命中节点数 ≈ ceil(B / C)
  受影响比例 ≈ 命中节点数 × k / N
  远程流量占比 ≈ 1 - min(B, C) / B
```

其中 `N` 为 Store 节点数，`B` 为长请求 KV 块数，`C` 为每节点本地可容纳块数。随机策略会把请求块分散到几乎所有节点；局部优先策略把同一写入请求集中在前几个候选节点上，减少单节点爆炸半径和远程访问。模型不含全局容量竞争和真实写入顺序，只用于判断数量级。

## 限制

- 工具不估算模型计算吞吐；`C_P`、`C_D` 必须实测；
- 不模拟 batch 调度、prefix cache 命中率、MoE all-to-all、EPLB、KV 分页分配器、真实请求队列；
- 对 MLA/MoE/wide-EP 的 TP/PP 切分和 KV 复制仅为容量近似，需要手动覆盖时请明确使用高级字段；
- 2026 新模型预设不是完整的官方 serving 复现：Kimi K3.1 的 KDA/DSA/MLA 与 TP 复制关系、GLM-5.3 的 DSA indexer 精度、DeepSeek-V4.1 的 shared KV/FP4 精度都需要按实际框架再校准；
- GLM-5.4 没有公开权重或 config，预设只是“GLM-5.3 基座 + 28×128 loop window”的数量级估算；
- Network 模型按每节点 NIC 均分给 GPU 估算，NUMA 和 oversubscription 是显式惩罚项，不是完整 IB/RoCE 仿真；
- Placement 模型是单副本近似，不建模多副本、全局容量和真实写入顺序；
- 不同 vLLM/SGLang/Mooncake 版本的并行、连接器和异构 TP 支持不同，请结合实际版本确认；
- “最优”是压测与 SLO 的交点，不是本工具直接输出的单一答案。

## 文件结构

```text
index.html          UI
app.js              UI 逻辑
calc.js             计算核心（浏览器 window.PDCalc / Node module）
tests/calc.test.js  单元测试
```

## 测试

```bash
node tests/calc.test.js
```

## 致谢

- KV cache 口径参考 [KVCache.AI KV Cache Size Calculator](https://kvcache.ai/tools/kv-cache-size-calculator/)；
- 2026 模型目录、Kimi KDA/DSA/MLA、DeepSeek V4.1 shared KV/FP4 和 GLM-5.4 loop window 的公开实现参考 [KVCache.AI model catalog](https://github.com/kvcache-ai/kvcache-blog/blob/main/data/kv_cache_calculator/models.yaml) 与 [Kimi K3 day-0 支持说明](https://kvcache.ai/blog/kimi-k3-day0-support/)；
- 网络隔离、local-first KV Store 分配和故障半径思路参考了公开的 Mooncake / HiCache 生产实践讨论；
- P/D 异构布局示例参考了 [vLLM: Optimizing Kimi K3.1 Pro on NVIDIA Vera Rubin](https://vllm-project.github.io/2026/12/10/kimi-k31-pro-vera-rubin.html)；
- 模型预设值来自公开模型配置/模型卡：[Kimi-K3.1-Pro](https://huggingface.co/moonshotai/Kimi-K3.1-Pro)、[GLM-5.3](https://huggingface.co/zai-org/GLM-5.3)、[DeepSeek-V4.1-Flash-1017](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017)、[GLM-5.4 docs](https://docs.z.ai/guides/llm/glm-5.4)，具体以实际模型版本为准。
