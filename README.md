# 屏蔽室设备与交接

以前的签检封箱只读频点覆盖，使用独立终端；试验设备只回读本机的档、角度和采样任务。调度由工厂的新工位接手。用 Node.js 22 或更高版本，进入项目目录运行 npm test 检查现有设备样本。现有 TCP 台可通过 node device.mjs receiver 0 和 node device.mjs turntable 0 各起一个，首行是本机端口。命令和回包为 UTF-8 JSON 行。

接收机接受 query、start、complete，转台接受 query、position。写入带 operation、boot 和本机配置字段，query 带类型本身即可。start 另带 attenuation，position 带 angle。第一次 start 在接收机成功入本地运行队列后会关闭连接。第一次 position 触发转台复位，闸门关闭，原启动代写入无效，掉线后把转台和接收机各自查回。complete 是设备端的扫描结束，调用时记录实际结束，回包不是质量许可。receiver 换代需要独立状态，不能沿用转台 boot。接收机的记录期限包含实际驻留和结束，转台若复位则必须重新实际到位。

新版接收机还可用 dwell 下新采样。来件包含 first_kHz、step_kHz、points、angle、fixture、reference、attenuation、at_ms、hold_ms 及当前启动代和操作编号。支持 25、50、75、100 kHz 步进和 2–16 点，合成装置要求每点至少 5 毫秒驻留。position 可给实际工装 fixture。现场时钟以 complete 的 at_ms 探测能否读回；早于驻留到时只回 still-running，真实完成后原生采样片绑定本次工装、当前参考和位置。点值随请求改变，不能用旧二进制包替代新装置。如果现场在截点前实际换了夹具、底噪档或转台关门，应用要独立决定该次完成了哪部分及哪些设备下发应重新办理。样本中的收件时间与模拟发生的设备时标不能互相代替。

旧接收机的 raw-sweep.bin 为连续小端定长记录，sync 0xa267、session（模式代次）、seq、local_ms、bin_kHz、cdb（0.01dB）、atten（分贝整数）和 flags；类型依次为 u16、u16、u16、u32、u32、i16、u8、u8。flags 位0为底噪，位1为过载，位2为换片后的第一包。包尾有前18字节的加和模65536。序号按 u16 回卷。新机用每行一块 NDJSON，start 与 offset 是频段首点和点位偏移，片号不代表时间基准。工装资料给的是天线端换算范围，底噪和样件幅值均为 dB 界。噪底资格要求把新样、底噪、频点、接头、衰减及角度对齐，不宜用两个对数值直接相减作线性功率。reference.json 的 phases 给到场最早时刻、所占秒数以及已存在的本地承诺。玻璃门锁和转台分别给实际状态。

终检端 node inspection.mjs fixtures/legacy-pass.json 只读原报告的本机表格。位图位按低频到高频顺序，右侧二进制最低位对应第一频点，接收端保存的 case_id、basis_revision、fixture 和二进制覆盖一同核对。外库另起扫码端以自己的收件时刻和封箱标记确认，不因收到未知底噪代次或测点覆盖外的复测而合并放行。接到的放行票至少要包含扫描实际完成时刻、封箱范围与版次。device.mjs 只产生装置的状态及历史原始采样，封箱领用由工位与对方扫码端分别发生。
node locker.mjs 0 打开扫码端，POST /received 收 id、scope、completed、packed_at、reference，GET /received/{id} 查看本端实际入档时点及原来件。提交新收到的范围用新的签发号，历史号可查。chamber-surveys.json 两组现场反馈来自相同前序的不同现场分派，完整样本的案号、夹具、实际采用角及底噪都跟各自房间匹配。实际压装和老化晚于当次理想宽带扫描，固定首检台可以同时办理最低凭据。近场格式、两个实际探头和待复议记录见 near-field.md。

## 新工位编排层（本次交付）

工厂新工位由 `node workstation.mjs` 提供：`npm start` 会自行拉起接收机、转台和扫码端（默认 HTTP 8787）；也可按上文分别启动三个设备台后用 `--receiver-port/--turntable-port/--locker-url` 附加。工位负责开单与准入（门联锁、转台实际到位、当前夹具装配、参考源交付身份与有效段）、驻留排队与断线对账、保守频点界与峰值时间、三档处置（重新驻留 / 部分工序使用 / 终检放行）、旧点位图与底噪版次核查、外库放行票核销、局部小段更正、两室共用参考源的路径与承诺台账，状态落盘后可重开续作。

启动命令、HTTP API、判定规则和测试-需求对应关系见 [DELIVERY.md](./DELIVERY.md)。`npm test` 共 25 项（原 8 项基线 + 10 项领域规则 + 2 项工位端到端 + 5 项设备链路），全部本地可复跑；核心端到端测试用真实子进程与故障代理覆盖“排队后到设备采用之间断线”“工位重开后的下一次真实操作”“原夹具回放/新夹具过机/错代参考三情形”以及外库独立核销与局部更正。
