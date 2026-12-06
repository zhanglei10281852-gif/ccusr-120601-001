# 新工位服务与联调测试交付说明

本目录在原有设备模拟器（`device.mjs`、`locker.mjs`、`inspection.mjs`、`probe.mjs`、
`coupler.mjs`、`rack.mjs`、`spool.mjs`、`cabinet-return.mjs`、`checkout-proof.mjs`）
之上，新增工厂新工位编排层 `workstation.mjs` 与 `lib/` 领域模块，并用
`test/domain.test.mjs`、`test/workstation-e2e.test.mjs`、`test/equipment-links.test.mjs`
把题面要求的断线/重启/重测/更正/外库核销等链条做成可本地复跑的联调测试。

Node.js >= 22，无第三方依赖。

## 1. 启动命令

### 方式 A：一键联调（工位自己拉起采集机、转台、外库扫码端）

```bash
cd /workspace
npm start            # 等价于 node workstation.mjs
# 默认 HTTP 端口 8787，状态盘 ./var/workstation/state.json
# 首行 stdout 打印实际 HTTP 端口；stderr 打印三个设备台端口
```

也可以指定端口与独立状态盘：

```bash
node workstation.mjs --port 8787 --data ./var/ws-shift-A
```

收到 SIGTERM/SIGINT（或终端 Ctrl-C）时，工位关闭 HTTP、把状态原子落盘，
并一并停掉它拉起的三个设备子进程。

### 方式 B：采集机、转台、放行站分别运行（题面要求的联调形态）

三个设备台各起一个（首行是本机端口）：

```bash
node device.mjs receiver 0     # 接收机（旧 start/complete 与新 dwell 同一进程契约）
node device.mjs turntable 0   # 转台
node locker.mjs 0              # 外库扫码端 HTTP
```

然后把端口交给工位（也可用环境变量 `WS_PORT`/`WS_DATA`/`RECEIVER_PORT`/
`TURNTABLE_PORT`/`LOCKER_URL`）：

```bash
node workstation.mjs --port 8787 --data ./var/ws-shift-A \
  --receiver-port <接收机端口> \
  --turntable-port <转台端口> \
  --locker-url http://127.0.0.1:<扫码端端口>
```

工位只通过设备原接口（UTF-8 JSON 行 / HTTP / UDP / 二进制帧）与各台交互，
不修改任何设备脚本的协议。

### 测试

```bash
npm test                 # node --test：基线 8 + 领域 10 + 端到端 2 + 设备链路 5 = 25 项
npm run test:domain      # 纯规则与夹具核算（快）
npm run test:e2e         # 工位 CLI 全链路（真实子进程 + 故障代理 + 重启）
node --test test/equipment-links.test.mjs
```

所有测试都在本机 `127.0.0.1` 与临时目录中运行，不访问外网；可反复执行。

## 2. 工位 HTTP API（JSON）

| 方法与路径 | 作用 |
| --- | --- |
| `GET /api/health` | 工位与已配置设备端口 |
| `GET /api/state` | 完整持久化状态（委托/提案/批次/判定/签放/审计） |
| `POST /api/orders` | 对（含未登记样件）开委托；请求体含 `request` 驻留网格与 `basis` 当次工艺边界 |
| `GET /api/orders` / `GET /api/orders/:id` | 列表 / 单委托全量视图 |
| `POST /api/orders/:id/gates` | 投递门联锁、机械采用、晚到转角回读等现场事件 |
| `POST /api/turntable/position` | 经设备原接口驱动转台，自动处理首次 position 复位与 boot 换代 |
| `GET /api/turntable/query` | 回查转台真实状态并识别进程重启（boot 回退） |
| `POST /api/orders/:id/dispatch` | 排队下发 dwell（支持 `{proposal_id}` 同操作重发）；断线置 `unknown` |
| `POST /api/orders/:id/reconcile` | 回查接收机扫描队列，以硬件记录确认真实采用的提案 |
| `POST /api/orders/:id/complete` | 用现场时钟 `at_ms` 探完成；早于驻留到时返回 `still-running`，到点 ingest 采样 |
| `POST /api/orders/:id/measure-legacy` | 走旧接收机 `start/complete` 取回 `raw-sweep.bin`，解析帧并按旧点表/底噪版次评估 |
| `POST /api/orders/:id/legacy-inspection` | 生成 `local-emc-3` 位图报告并调用 `inspection.mjs` 实读 |
| `POST /api/orders/:id/retest` | 三种复测：`replay-original` / `new-fixture` / `wrong-reference` |
| `GET /api/orders/:id/report-validity` | 逐批次给出有效性与旧端是否可解释 |
| `POST /api/orders/:id/correct` | 带开箱退回/托盘/机械证据的小段更正，只重算被更正频点 |
| `POST /api/orders/:id/release` | 保守判定通过后向 `locker.mjs` 提交放行票（新签发号） |
| `GET /api/orders/:id/receipts` | 回读外库扫码端各自入档的实际收件 |
| `GET /api/planning/plan` / `POST /api/planning/decide` | 两室共用参考源路径核算与操作员路径采纳 |
| `POST /api/racks/register`、`GET /api/racks/:name/probe`、`POST /api/racks/:name/act` | 定位架/带锁载架 |
| `POST /api/authority/check` | 经 `checkout-proof.mjs` 原契约核验签件（验签/收件人/时窗/原件） |
| `GET /` | 极简值班面板（委托与路径决策摘要） |

状态原子写入 `<dataDir>/state.json`（先写 `.candidate` 再 rename），
工位进程重启后委托、提案、批次、更正、签放与审计全部可续作。

## 3. 测量判定规则（`lib/evaluate.mjs`、`lib/legacy-sweep.mjs`、`lib/legacy-signoff.mjs`）

- 每个可用频点输出**保守界**：样值叠加不确定度区间得到 `[low_cdb, high_cdb]`，
  对上限限值用 `high_cdb ≤ limit` 判合格；同时记录**采用的峰值时间**
  （新机为 `complete` 的现场 `at_ms`，旧帧为帧内 `local_ms` 短轴，二者不与工位墙钟互替）。
- 旧机过载帧（flags 位1）只给出 `{kind:'at-least'}` 界，一律 `redwell`，不得据此放行；
  序号按 u16 回卷校验，包尾 18 字节和校验逐帧核对。
- 底噪资格要求频点、衰减档、接头、角度、底噪版次全部对齐；换衰减/换线后
  没有同会话同频底噪电平的点只给 `partial-use`，不支撑整带签放。
- 不同装配键（房间|夹具|角度|接头|参考代次|底噪版次）的读数**永不互相补点**
  （“新机段内丢一片不得用同频另一面补齐”）。
- 三档操作员结论：`releasable`（可送终检放行）、`partial-use`（只供窄带首检/压装等部分工序）、
  `redwell`（必须重新下发驻留/复测）；保守下界仍超限为 `reject`。
- 旧签放台只接受原始频点位图（bit0=第一频点，低位优先）与对应 `basis_revision`；
  工位在交 `inspection.mjs` 前做版次/夹具/位图越界核查，篡改版次或越界位直接拒绝。
- 放行票字段与 `locker.mjs` 契约一致：小写签发号、`scope`、`completed`、`packed_at ≥ completed`、
  `reference`；同一编号不同字节由扫码端 409，新范围必须用新签发号，历史号可查。

## 4. 题面关键链条与测试对应

- **采集机/转台/放行站分别运行 + 断线对账**：
  `test/workstation-e2e.test.mjs` 测试 1 步骤 1–4。故障代理
  （`lib/fault-proxy.mjs`，`allowHalfOpen`）精确丢弃第一条 dwell 回包；
  工位把提案置 `unknown`，`reconcile` 回查设备扫描队列，断言硬件真实采用的
  operation/网格/夹具/参考/角度；同 operation 重发由设备幂等返回。
- **排队后到设备采用之间的断线 + 重开工作站后的下一次真实操作**：同测试步骤 5–6，
  杀掉并重启工位 CLI（同一状态盘、同一批设备与代理），先收到 `still-running/due`，
  到点完成并出保守判定。
- **准入三条件**：真实转台 `position` 完成首次复位/boot 对账并回读到位；
  门联锁与机械采用事件经 gates 投递；dispatch 前核对门闭合与当前角度/夹具。
  转台独立重启丢待办、boot 回退识别、晚到旧转角回读不覆盖当前采用：
  `test/equipment-links.test.mjs` 测试 1。
- **新未登记样件 + 换线缆/屏蔽室 + 旧机只观察部分频带 + 现场追测 + 外库独立核销**：
  e2e 测试 1 全流程。旧 `raw-sweep.bin` 实经旧机 complete 取回，解析出
  观测 `[22400,22500,22600]`、缺 `22700`、`22600` 过载；旧位图仅覆盖对齐的
  `[22400,22500]`（coverage `0x3`，`inspection.mjs` 实读 covered=2）；
  新机 dwell 全带四点保守合格后签 `field-d7-full-01`，测试直接 GET 外库扫码端
  核对 scope/packed_at/completed/reference 与扫码端自身 `at`。
- **复测三情形与旧端有效性**：e2e 步骤 8。原夹具回放有效；新夹具 `jaw-5/90`
  经真实转台采用后过机，作为新装配批次且不回补原决策；错代参考
  `REF-T21/west/t310`（`legacy-press-7`）被新机接受采样但工位权威判无效；
  `/report-validity` 区分旧程批次 `old_terminal_valid=true` 与错代批 false。
- **局部重测更正**：e2e 步骤 11。证据必须含开箱退回、定位托盘、机械回读；
  更正段 `[22600,22700]` 使用新参考见证段（9900–10100）与小段 dwell，
  仅这两点改用更正批次峰值（`peak_at_ms=10020`），`[22400,22500]` 仍采用原批次；
  更正段新票 `field-d7-corr-02` 由外库实读，旧票 `field-d7-full-01` 原样可查，
  `/receipts` 可分别查询。
- **两室/共享参考源与板 A/B 承诺**：`lib/schedule.mjs` + `test/domain.test.mjs` 测试 5。
  单室关键路径 A=56s、B=67s 均可在参考源自检窗 [100,240] 内完成；
  两室含换源 19s 合计 142s > 140s，故同一参考源一段证期内做不完两整带；
  `A-full`/`B-full` 任一操作员路径都满足“当天两件最低办理（独立台窄带/老化首检）
  + 装车班至少一份完整出厂记录”，并给出另一批次下一班补齐的剩余承诺台账。
  工位 `POST /api/planning/decide` 采纳任一路径并落盘。
- **外库近场双探头**：`lib/nearfield.mjs` 按脉冲包夹对时、相位区间转工装坐标、
  两复向量平均取模并计入转换量程与漂移保守界；域测试用 `locker-rework.json`+
  `box-nearfield.ndjson` 断言保留点、`22750` 旧网格退役需上台、回放/他件行被剔除；
  `equipment-links` 测试 4 用真实 UDP `probe.mjs` 验证试音标记、换接头 boot/connector、
  新采样目标四点与异或校验。
- **低频耦合/隔离罩更换**：`lib/injection.mjs` 实现帧编解码与矩阵反解（±5mV 角点区间）；
  域测试断言左台新罩 29925 反解区间跨 135mV → `unproven-pending` 保留待测，
  右台稳定罩 30000 两源保守合格 → 可按 `d2-cabinet-card.txt` 转西柜；
  并对真实 `coupler.mjs left/right` 验证换线组 route9/boot10 与注入列系数。
- **周转柜分片与签件权限**：`lib/transfer.mjs` 做分片摘要校验、缺段区间定位、
  同 contentID 装配与跨版次拼接拒绝；`equipment-links` 测试 3 对真实 `spool.mjs`
  北/南柜分片、重启重开，分别实读旧件（完整）、新件（完整）与缺段来件
  （缺 `[52,92]`、`[140,180]`）；域测试与 links 测试 5 用真实 `checkout-proof.mjs`
  验 `north-retained/south-legacy/south-replacement` 的签名、收件人、时窗与原件哈希。
- **出货定位架换线**：`lib/rack-ledger.mjs` 体现“挡板开≠空架”，须独立光电清旧箱、
  新适配器实际采用（朝向/架宽在模型区间）、新箱方向与包宽匹配才可 seat；
  `equipment-links` 测试 2 驱动真实 `rack.mjs south-L4` 走完 open→错误 boot 拒绝→
  lift(clear)→重启 boot2→lock-adapter→seat，旧 ref 事实全部保留。
- **既有 8 项基线测试**保持全绿，覆盖旧帧校验、首次断线物理结果、终检位图、
  扫码端 409、探头协议、柜端范围、spool 脏尾/重启、货架登记与耦合 CRC。

## 5. 目录索引

```
workstation.mjs                 工位 HTTP 服务 + CLI（可自带设备或附加到已运行设备）
lib/workstation-service.mjs     委托/提案/批次/判定/签放/更正/路径决策领域服务与持久化
lib/device-client.mjs          JSON 行客户端、boot 代次跟踪、接收机/转台/架客户端
lib/fault-proxy.mjs             联调用可丢弃匹配回包的 TCP 故障代理
lib/legacy-sweep.mjs            raw-sweep.bin 定长帧解析与校验
lib/legacy-signoff.mjs          local-emc-3 位图构造/解码/版次核查
lib/evaluate.mjs                保守界、对齐、三档处置与整单汇总
lib/schedule.mjs                两室共享参考源排班与承诺台账
lib/nearfield.mjs               双探头 I/Q 相干合成与复测裁决
lib/injection.mjs              耦合帧编解码与正交注入反解
lib/transfer.mjs               分片装配、跨版次拒绝、签件/原件核验
lib/rack-ledger.mjs            载架接续裁决
lib/probe-client.mjs            UDP 探头客户端
lib/harness.mjs                 测试进程/端口/HTTP 辅助
test/baseline.test.mjs          原有 8 项设备样本检查（未改契约）
test/domain.test.mjs            10 项纯规则/夹具/真实 CLI 核算
test/workstation-e2e.test.mjs   2 项工位 CLI 全链路（含断线/重启/三复测/更正/外库核销）
test/equipment-links.test.mjs   5 项转台重启/载架/周转柜/探头/签件真机链路
```

## 6. 复跑结论

本机 `npm test` 结果：`# tests 25 / # pass 25 / # fail 0`，连续多轮复跑稳定，
测试结束后无遗留设备进程。所有外部协作端（设备台、扫码端、旧签放台）均由仓库自带脚本
在本机临时端口启动，证据数据来自 `fixtures/` 中当次生效的委托与现场样本。
