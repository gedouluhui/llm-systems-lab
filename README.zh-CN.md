# llm-systems-lab 中文快速开始

[English](README.md)

## 快速开始与支持状态

### 问题
把小型 LLM 推理系统的数值正确性变成可执行证据，覆盖全前缀解码、增量 KV 缓存、故障注入和逻辑分页记账。

### 安装

从源码检出安装开发与测试依赖：

```sh
npm install
npm run build
```

若只消费包 API，可在仓库运行 `npm pack`，再在消费项目执行 `npm install /path/to/llm-systems-lab-0.1.0-a3.tgz`，然后从 `llm-systems-lab` 导入。这是本地 tarball 安装流程，不表示已经发布到 npm registry。

```ts
import { runExperiment, type ExperimentInput } from 'llm-systems-lab';

const input: ExperimentInput = { schemaVersion: 1, seed: 7, tokens: [1, 4, 2], fault: 'none' };
const report = await runExperiment(input);
console.log(report.comparison.passes); // true
```

### 成功命令
```sh
npm run build && node dist/src/cli.js demo
```
预期：正常路径通过，每种注入分歧都在 position 1 被抓到；退出码 0。

### 故意失败命令
```sh
npm run build && node dist/src/cli.js run --seed 7 --tokens 1,4,2,8,3,9 --fault cache-overwrite
```
预期：报告指出 position 1 发生分歧；退出码 1。

### 证据与覆盖边界
<!-- verification-evidence:start -->
证据包括 243 项 TypeScript 测试组成的完整套件（macOS：通过 241 项并跳过 2 项平台专属 native-spawn 用例；Windows/Linux：243 项全部通过）及 130 个独立 NumPy fixture 用例、23/23 项 Web 测试、18/18 项 Python 测试、11/11 个变异体、20/20 个浏览器 E2E 场景，以及 scripts/verify.mjs 八阶段总验收。这些是冻结的小型解码器契约的回归与集成证据，不是对所有输入的证明，也不是模型质量测量。
<!-- verification-evidence:end -->

### 支持状态
当前版本 0.1.0-a3 是 A3 公开测试版。支持环境：Node.js >= 22.18.0；仅在运行参考测试时需要 Python 3 与 NumPy；浏览器 E2E 需要本机 Edge 或 Chrome。维护为尽力而为，不提供 SLA 或生产支持承诺。

### 独立 PyTorch 适配器审计

`llm-systems-lab` 根入口导出 `auditAdapter()` 与 `DecoderAdapter` / `AdapterRun` 类型。每次运行提供权重指纹、全前缀与缓存两条路径在每个位置的 logits 和各层 hidden，以及最终展平 KV cache。审计校验冻结 fixture 的 SHA-256，使用 `atol=1e-5`、`rtol=1e-4` 检查全部 130 个用例，并报告最早失败的用例、位置与字段。每次适配器调用都会收到独立冻结的输入与 token 副本，调用后再次校验 token 完整性和预期步骤数，防止 mutation 减少审计工作量。最终缓存失败归因到最早不匹配的 K/V 槽位；结构、位置、权重指纹或缓存轨迹不合法时直接拒绝。

```ts
import { auditAdapter, createDecoderAdapter, createModel } from 'llm-systems-lab';
const report = await auditAdapter(createDecoderAdapter(createModel(7)));
console.log(report.ok, report.firstFailure, report.work.source);
```

工作量只能二选一：由完整逐层 `cacheEvents` 在测试工具侧推导，或显式声明 `work: { source: 'adapter', steps: [...] }`。缺失或混用两种来源会报错。轨迹与计数器都是声明值，不是实测运行时间或 GPU 成本。

离线示例独立实现 PyTorch 全矩阵与增量缓存路径，生成冻结用例顺序的 JSON，再调用本地 CLI；不需要服务、网络、registry 或模型下载：

```sh
npm run build
python -m pip install numpy torch  # 仅在尚未安装时需要
python -m unittest discover -s examples -p "test_*.py" -v
python examples/pytorch_decoder.py --output artifacts/pytorch-adapter.json
python examples/pytorch_decoder.py --output artifacts/pytorch-fault.json --inject cache-overwrite
```

正常示例审计 130 个用例、1,155 个位置并退出 0。负控制使用真实机制：`cache-overwrite` 通过 K/V 缓存写入覆盖 0 号槽，`position-offset` 在位置 0 之后读取下一个位置嵌入。两者产物既不同于基线，也彼此不同，并且都必须退出 1 且 `firstFailure.position === 1`。也可运行 `node dist/src/cli.js audit-adapter FILE` 审计 `{ "runs": [...] }` JSON（上限 32 MiB）；一致退出 0，数值分歧退出 1，非法输入退出 2。本地 tarball 在 `dist/oracle/` 中包含冻结 oracle。

### 限制
权重未训练；分页是逻辑字节记账而非实测显存；浏览器证据来自 Windows 上的 headless Edge；页面耗时是 JavaScript 计算时间；130 个用例是回归证据而非通用正确性证明。1.0 之前 CLI 与导出接口可能变化。
