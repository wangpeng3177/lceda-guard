# 嘉立创EDA AI生态热身赛 · 立项申报直接复制粘贴稿

> **使用方法**：登录活动页 <https://oshwhub.com/activities/ai-hardware-tool-ecosystem> 点击 **「报名立项」**，按页面表单对应栏位直接复制下方内容粘贴即可（全程约 2 分钟）。

---

## 1. 项目名称
**LCEDA-Guard：基于嘉立创EDA CLI 的原理图跨手册语义避坑审查与自动修复 Agent**

## 2. 参赛赛道
**AI Agent 赛道**（单选）

## 3. 用户任务（目标用户、使用场景及解决的工程痛点）
- **目标用户**：使用嘉立创EDA专业版进行板级硬件设计的电子工程师、嵌入式开发者、高校电子竞赛学生及开源硬件创客。
- **使用场景**：原理图绘制完成、准备转 PCB 打样前的**「首板防翻车深度设计审查（Deep Semantic Review）与一键纠错」**阶段。
- **解决的核心痛点**：
  嘉立创EDA内置的基础 DRC 仅能检查“单端网络、未连接引脚、位号冲突”等**语法级连通性错误**，无法识别导致硬件首板报废重打样的**高频电气语义与跨器件手册隐患**，例如：
  1. **接口协议漏件**：16P/24P USB Type-C 受电端（Sink）`CC1`/`CC2` 漏接独立 `5.1kΩ` 下拉电阻（或两脚共接同一电阻），导致 C-to-C 线无法诱骗 5V 供电；`I2C`（SDA/SCL）总线整网漏接上拉电阻。
  2. **电源树（Power Tree）耐压与压差越界**：输入 12V/24V 网络接入最大耐压仅 5.5V/6V 的低压 LDO、滤波电容额定耐压低于所在网络电压裕量、分压反馈电阻算错输出电压。
  3. **最小系统与信号反接隐患**：MCU 串口 `TX-TX / RX-RX` 同名反接、复位/BOOT 引脚悬空逻辑错误、晶振负载电容数量级误填（如将 `20pF` 误填为 `20uF`）、芯片电源脚缺失退耦电容。
  `LCEDA-Guard` 让用户通过一条命令（或对话指令）即可对本地 `.eprj3` 工程完成**电源树拓扑推导 + 跨 Datasheet 电气裕量审查 + 画布坐标高亮批注 + 确定性缺陷自动补件连线修复**的完整闭环。

## 4. 接入方式（CLI API 与 `.eprj3` 实质接入说明）
本项目深度基于 **嘉立创EDA专业版桌面端（v4.1.126+）内置 `lceda-pro` CLI** 实现全链路读写闭环，绝不使用预设静态结果：
1. **工程会话管理**：通过 `lceda-pro doctor`、`mode query` 校验运行环境，使用 `lceda-pro open --path <project.eprj3> --headless true` 开启独立隔离会话读取/操作 `.eprj3` 工程，任务结束后通过 `session close --session <id> --destroy` 安全释放，不干扰用户正在打开的编辑窗口。
2. **源数据与拓扑提取（Read）**：通过 `lceda-pro invoke --code-file` 调用 `DMT_Project`、`DMT_Schematic` 获取图页标识三元组（`projectId / schematicName / pageName`），使用 `SCH_SourcePrimitiveComponent.get()`、`SCH_SourcePin.getGeometry()` 提取全部器件参数与引脚精确几何信息，并结合 `SCH_Document.waitForAllDocsConsistent()` 与 `SCH_Netlist` / `SCH_Drc` 构建带电压传播推导的**硬件语义拓扑图（Hardware Semantic Graph）**。
3. **源数据自动修复与画布批注（Write）**：
   - **可视化定位批注**：调用 `SCH_SourcePrimitiveRectangle` 与 `SCH_SourcePrimitiveText` 在违规器件外围精确坐标绘制醒目审查标注框与修复说明。
   - **确定性缺陷自动修复**：调用 `SCH_SourcePrimitiveComponent`（`add` / `addNetFlag` / `updateAttribute`）、`SCH_SourcePin.getGeometry()`、`SCH_SourcePrimitiveWire.add()` 与 `SCH_SourcePrimitiveAttribute.updateNetLabel()`，自动补齐缺失的下拉/上拉/退耦阻容、修正错误容值/耐压属性或交叉纠正反接网络标签。
4. **双链路一致性屏障与产物核验（Verify）**：写入后严格执行 `SCH_SourceDocument.waitForPersistReady({ projectId })` 确保 `.eprj3` 源数据完整落盘，执行 `SCH_Document.waitForAllDocsConsistent()` 重建画布后重跑 `SCH_Drc` 确认零新增语法违规，调用 `lceda-pro format validate` 校验生成的 `.esch2` 流合法性，并通过 `SCH_ManufactureData` 导出修复前后原理图高清对比图与结构化审查报告。同时支持 `lceda-pro --mcp` 及主流兼容 OpenAI 接口的多厂商大模型接入。

## 5. 核心目标（可量化、100% 可自动化核验）
1. **目标 G1（CLI 自动化拓扑提取与电源树推导）**：输入任意合规 `.eprj3` 原理图工程，通过 `lceda-pro` CLI 自动提取器件清单、引脚连接关系并推导出各供电网络标称电压（支持跨越 0Ω 电阻、磁珠、电感及常见 LDO/DC-DC 器件），结构化拓扑 JSON 准确率 ≥ 95%。
2. **目标 G2（双引擎语义级隐患检出）**：结合「确定性电气图论规则引擎 + 大模型跨 Datasheet 语义推理」，覆盖 **5 大类高频首板隐患**（Type-C CC 配置错误、I2C/开漏缺失上拉、电源树器件/电容耐压越界、UART 同名反接、晶振/退耦无源参数异常），在内置标准测试集上核心隐患召回率 ≥ 90%，对零缺陷黄金工程误报数 = 0。
3. **目标 G3（基于 `SCH_Source*` 的画布批注与自动修复闭环）**：针对检出的隐患自动在原理图副本对应坐标写入可视批注框；对至少 **4 类典型确定性缺陷**（补齐 Type-C CC1/CC2 独立 5.1kΩ 下拉电阻并接地、补齐 I2C 上拉电阻、修正超限阻容参数属性、纠正反接网络标签）实现全自动写入修复，修复后自动通过 `waitForPersistReady`、`waitForAllDocsConsistent`、`SCH_Drc` 校验（新增 DRC 错误 = 0）及 `format validate` 校验。
4. **目标 G4（可视化前后对比交付）**：每次运行自动输出包含器件位号、网络名、Datasheet 依据、风险等级的中文 Markdown/HTML 审查报告，以及自动导出的修复前/修复后原理图对比渲染图。
5. **目标 G5（多模型厂商兼容验证）**：同一代码版本与同一组 `.eprj3` 验收样例，实测跑通 **≥ 5 家不同大模型厂商**（如 DeepSeek、通义千问 Qwen、智谱 GLM、Kimi、Gemini 等），输出完整可复现命令与测试日志。

## 6. 验收样例（正常场景与异常场景）

### A. 正常场景验收样例（5 组真实 `.eprj3` 工程）
| 样例编号 | 输入工程场景 | 预期审查与修复结果（可自动断言核验） |
| :--- | :--- | :--- |
| **Case-01** | **Type-C 供电 + LDO 降压板（含埋坑）**：16P Type-C 母座 `CC1/CC2` 悬空；12V 输入接入 6V 耐压 LDO 且输入滤波电容耐压仅 6.3V | 1. 准确检出 CC 悬空与 LDO/电容耐压越界；<br>2. 自动调用 `SCH_Source*` 为 `CC1/CC2` 分别放置独立 `5.1kΩ` 电阻接地并连线、更新滤波电容耐压属性、高亮标注超压 LDO；<br>3. 修复后 `SCH_Drc` 零报错，导出前后对比图。 |
| **Case-02** | **MCU 最小系统通信板（含埋坑）**：CH32/STM32 串口与 USB 转串口芯片 `TX-TX / RX-RX` 同名直连；8MHz 晶振负载电容误填 `22uF` | 1. 准确检出 UART 发送端冲突反接与晶振负载电容数量级异常；<br>2. 自动交叉修正 `UART_TX/UART_RX` 网络标签并将电容属性修正为 `22pF`；<br>3. `waitForPersistReady` 落盘后复查隐患清零。 |
| **Case-03** | **多传感器 I2C 采集板（含埋坑）**：OLED 与温湿度传感器共用 `I2C_SDA / I2C_SCL` 总线但整网缺失上拉电阻 | 1. 准确识别开漏总线无上拉隐患；<br>2. 自动放置 2 颗 `4.7kΩ` 上拉电阻连接至 `3V3` 网络并完成正交导线连接；<br>3. 网表复核确认 `SDA/SCL` 已通过上拉接入 `3V3`。 |
| **Case-04** | **带外挂 Datasheet 芯片应用板**：输入工程 + 指定电源/接口芯片 PDF 手册片段，外围使能脚或引脚耐压违反手册推荐范围 | 大模型结合提取的手册电气参数表定位违规引脚，在报告中给出手册依据并在原理图对应器件位置生成可视批注框。 |
| **Case-05** | **零缺陷黄金基准板（防误报验证）**：完整合规的 Type-C 锂电充电 555 呼吸灯工程 | 审查结论为 `PASS（0 致命隐患 / 0 误报）`，不产生多余修改，证明审查严谨性。 |

### B. 异常与边界场景验收样例
| 样例编号 | 异常/边界输入条件 | 预期容错与安全恢复行为 |
| :--- | :--- | :--- |
| **Edge-01** | **路径不存在、非 `.eprj3` 文件或空原理图工程** | CLI 前置校验立即拦截，返回明确中文错误码与修复提示，不产生残留孤儿进程或未关闭的 Headless 会话。 |
| **Edge-02** | **嘉立创EDA桌面端未启动 / 版本低于 v4.1.70** | 自动调用 `detect` 与 `doctor` 探针识别环境状态，友好提示启动客户端或升级版本，绝不伪造静态输出。 |
| **Edge-03** | **大模型 API 超时、断网或返回格式异常** | 自动触发重试与降级保护：确定性电气图论规则引擎仍可独立输出核心检查结果；修复写回前采用副本/事务校验机制，若 `SCH_Drc` 或 `format validate` 未通过则自动回滚，绝不损坏用户原工程文件。 |
