# 屏蔽室设备与交接

以前的签检封箱只读频点覆盖，使用独立终端；试验设备只回读本机的档、角度和采样任务。调度由工厂的新工位接手。用 Node.js 22 或更高版本，进入项目目录运行 npm test 检查现有设备样本。现有 TCP 台可通过 node device.mjs receiver 0 和 node device.mjs turntable 0 各起一个，首行是本机端口。命令和回包为 UTF-8 JSON 行。

接收机接受 query、start、complete，转台接受 query、position。写入带 operation、boot 和本机配置字段，query 带类型本身即可。start 另带 attenuation，position 带 angle。第一次 start 在接收机成功入本地运行队列后会关闭连接。第一次 position 触发转台复位，闸门关闭，原启动代写入无效，掉线后把转台和接收机各自查回。complete 是设备端的扫描结束，调用时记录实际结束，回包不是质量许可。receiver 换代需要独立状态，不能沿用转台 boot。接收机的记录期限包含实际驻留和结束，转台若复位则必须重新实际到位。

旧接收机的 raw-sweep.bin 为连续小端定长记录，sync 0xa267、session（模式代次）、seq、local_ms、bin_kHz、cdb（0.01dB）、atten（分贝整数）和 flags；类型依次为 u16、u16、u16、u32、u32、i16、u8、u8。flags 位0为底噪，位1为过载，位2为换片后的第一包。包尾有前18字节的加和模65536。序号按 u16 回卷。新机用每行一块 NDJSON，start 与 offset 是频段首点和点位偏移，片号不代表时间基准。工装资料给的是天线端换算范围，底噪和样件幅值均为 dB 界。噪底资格要求把新样、底噪、频点、接头、衰减及角度对齐，不宜用两个对数值直接相减作线性功率。reference.json 的 phases 给到场最早时刻、所占秒数以及已存在的本地承诺。玻璃门锁和转台分别给实际状态。

终检端 node inspection.mjs fixtures/legacy-pass.json 只读原报告的本机表格。位图位按低频到高频顺序，右侧二进制最低位对应第一频点，接收端保存的 case_id、basis_revision、fixture 和二进制覆盖一同核对。外库另起扫码端以自己的收件时刻和封箱标记确认，不因收到未知底噪代次或测点覆盖外的复测而合并放行。接到的放行票至少要包含扫描实际完成时刻、封箱范围与版次。device.mjs 只产生装置的状态及历史原始采样，封箱领用由工位与对方扫码端分别发生。
node locker.mjs 0 打开扫码端，POST /received 收 id、scope、completed、packed_at、reference，GET /received/{id} 查看本端实际入档时点及原来件。提交新收到的范围用新的签发号，历史号可查。chamber-surveys.json 两组现场反馈来自相同前序的不同现场分派，完整样本的案号、夹具、实际采用角及底噪都跟各自房间匹配。实际压装和老化晚于当次理想宽带扫描，固定首检台可以同时办理最低凭据。近场格式、两个实际探头和待复议记录见 near-field.md。
