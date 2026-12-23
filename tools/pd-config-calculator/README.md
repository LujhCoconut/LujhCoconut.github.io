# PD / KV Cache Calculator

一个纯前端的离线小工具，用来做 LLM 推理部署的容量速算：

1. 输入模型结构，计算 **KV Cache size**（GQA / MQA / MLA）；
2. 输入 GPU 显存、节点 GPU 数、TP/PP，检查权重 + KV + 运行时开销能否放下；
3. 估算单实例在平均长度和 max context 下的 KV 并发容量；
4. 输入 P/D 单实例实测吞吐 `C_P`、`C_D`，计算 P:D 配比、实例数、GPU/节点需求；
5. 估算 prompt KV 传输时间，并提示它是否可能抵消 PD 分离的收益。

## 使用

直接用浏览器打开 [index.html](index.html)，不需要安装依赖、不需要启动服务。

页面默认加载一个可编辑示例：

- 模型：Llama-3.1-70B-Instruct，BF16，TP=8，H200 141GB × 8/节点，共 10 节点；
- 输入/输出：2K / 500 tokens；
- 示例 P/D 吞吐：20,000 input tokens/s、2,000 output tokens/s。

这些吞吐数字只是演示；点击 **加载示例** 会恢复它们。真实部署请替换成你在目标并发和 SLO 下用 vLLM benchmark 测到的值。

### 输入模型 config.json

支持直接选择 Hugging Face 风格的 `config.json`，会自动识别：

- `num_hidden_layers`、`num_attention_heads`、`num_key_value_heads`；
- `head_dim` 或由 `hidden_size / num_attention_heads` 推导；
- `max_position_embeddings` / `max_seq_len` 等上下文长度字段；
- `kv_lora_rank`、`qk_rope_head_dim`（MLA，例如 DeepSeek）；
- `torch_dtype` / `dtype`；
- `text_config` 嵌套结构（多模态 checkpoint）。

**`config.json` 通常不包含总参数量**，导入后需要手动填写 `总参数量 (B)`，否则权重显存无法计算。

## 计算口径

### 权重

```text
权重显存 = 总参数量 × 每参数字节
BF16/FP16 = 2 bytes，FP8/INT8 = 1 byte，INT4 = 0.5 byte（近似）
```

MoE 模型的权重显存使用**全部专家参数**；`EP/EPLB` 的专家切分没有在本工具中精确建模。

### KV

标准 GQA / MQA / MHA：

```text
KV/token = 2 × 全注意力层数 × KV heads × head_dim × KV 精度字节
```

MLA（例如 DeepSeek）：

```text
KV/token = 全注意力层数 × (kv_lora_rank + qk_rope_head_dim) × KV 精度字节
```

口径和 KVCache.AI 的 KV Cache Size Calculator 类似：**只估算逻辑 payload，不含模型权重、页/块分配 padding、临时运行时 buffer**。

遇到滑动窗口、混合注意力、压缩缓存、indexer cache 或新架构时，可使用高级输入：

- `额外 KV bytes / token`：追加模型专属缓存；
- `直接覆盖 KV bytes / token`：用你的公式结果直接替换自动计算。

### TP/PP 显存可行性（近似）

```text
每卡权重 ≈ 总权重 / (TP × PP)
每卡 KV 容量 ≈ (单卡显存 × 利用率 - 每卡权重 - 运行时开销)
实例 KV 容量 ≈ 每卡 KV 容量 × TP × PP
```

这个模型对 GQA dense 最直观；对 MLA、MoE、wide-EP、DP-attention 只是粗略近似。生产部署请以 vLLM 启动日志中的 KV cache 大小、实际压测和 EP/EPLB 规划为准。

### P:D 配比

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

工具还会乘以 `1 + 额外冗余%`，并换算 GPU/节点数。实例数出现小数时，实际部署需要向上取整并预留故障余量。

**工具不会自动猜测 C_P/C_D**，因为这两个值随 TP/PP、batch、prefix 命中率、vLLM 版本、GPU 和网络变化；必须用你的目标配置压测。若 P、D 使用不同 TP/PP，需要分别测吞吐、分别计算资源；当前版本默认 P/D 使用相同 TP×PP（例如 MooncakeConnector 常见约束）。

### KV transfer

```text
KV transfer 时间 ≈ KV/token × 平均输入 token / 有效带宽
```

它会计入 TTFT。如果它接近或超过 prefill 计算时间，PD 分离的收益可能被网络抵消，需要考虑更高带宽、colocate，或减少跨节点 KV。

## 限制

- 不估算模型计算吞吐；`C_P`、`C_D` 必须实测；
- 不模拟 batch 调度、prefix cache、MoE all-to-all、EPLB、KV 分页和通信拓扑；
- 对 MLA/MoE/wide-EP 的 TP/PP 切分仅为容量近似；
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
- 模型预设值来自公开模型配置/模型卡，具体以实际模型版本为准。
