# 外库近场隔离台

左右探头分别用 node probe.mjs left 0 和 node probe.mjs right 0 启动。每个端口相互独立。其来件是接收位置为正后的 I/Q 电压计数，独立探头时间均为本进程开始后的毫秒，不能直接对比绝对值。动作 3 将 request 作为共同试音的编号，回包标识 0xc473，依次为 side u8、connector u8、boot u16、request u16、local_ms u32 和头12字节的 u16 异或。共同触发在机外发生，试音标记的现场时间界另提供。

采样下发为 12 字节小端，`{magic:u16=0x302a, action:u8, unused:u8, request:u16, step:u16, first_kHz:u32}`；动作 1 开当地一组点位，步进 25–500 kHz；动作 2 更换独立探头接头，此时 step 为当次接头号 7 或 8。返回在一个 UDP 包中，为 `magic:u16=0xab31, side:u8, connector:u8, boot:u16, sequence:u16, request:u16, local_ms:u32, first_kHz:u32, step_kHz:u16`，随后依频率升序 4 组 `I:i16,Q:i16`，最后为 u16 异或校验。独立身份由侧别、接头、启动及采用的请求确定。毫秒对应的参考时钟用独立现场试音登记。更换接头会换启动代并使序号从零重用。

`fixtures/locker-rework.json` 是一个独立的外库复测。文件定义旧段的半开有效期、工装方向、共同试音触发和物理相位。一次校准之间同一探头的时钟按两次独立脉冲包夹，其外不能外推。不同步或不同局部接头的一侧不能替另一侧。计量以电压矢量值给出；该台规定的合成幅值是在分别根据各相位区间转到工装坐标后求两复向量平均的模，再计入转换量程与总漂移；独立幅值也需保留。当前题材中的点号是具体 kHz，不把 75 和 100 kHz 网格按行号对齐，旧程只在实际匹配的频点查得到原证明。

外库另有两套柜内保管范围。用 node cabinet-return.mjs 0 存档路径 起柜端，用 GET /cabinet/east 或 /cabinet/west 读取实体卡和本端旧审计，POST 同路径办实收。来件字段为 code、origin_ref、operation、box、image_sha256、requested_khz。三种 operation 分别为 released、isolated、rechecked。扫码端依自己的实体卡范围读入；同一编号已有不同来件返回 409。新证明送给东柜可能被西柜拒绝，除非西柜本身实际保有该点。占用的架与已经各自加盖的状态保持独立。测试样卡的原字节为 physical-cabinet-card.txt。

耦合校验接口 node coupler.mjs 0 由低频台独立持有。TCP 原帧为12字节小端：0x4a76 u16、mode u8、输入通道 u8、事务号 u16、频率 kHz u32、注入毫伏 u16。mode 1 接一侧正交注入（source 1 或 2），mode 5 确实换上线路组（source 4 或 9 并重启测量）。回帧长22字节，0x764a、mode、线路和启动号、原事务、频率依次在偏移 0、2、3、4、6、8，接收机两通道 i16 在12和14，实际注入 u16 在16，CRC32 IEEE 在18（覆盖前18字节）。测量是受两个近场件共同影响的线性和，不同通道单独注入得到列系数；换线后旧列不能替当前两组。仅在 reference-coupling.json 给定的电平和误差范围内使用。原来的按当时条件已接实物的签检、换接后安排重测，以及新一箱的独立接受分别可查。

另外可用 node coupler.mjs 0 right 起另一套独立台。右台仍使用稳定隔离罩，硬件实际局部只有 30000 kHz，仅此点能在西柜按 d2-cabinet-card.txt 独立接触。左台刚接的新罩给本次 29925 kHz，独立转测后，件可被同一旧柜部分领取或继续等待；两个读数发生在同一物理箱，不在同一设备启动代。单次校准回读和工件回读各通道均保守取 ±5 mV，换线准备并不代表接收端已拿到新范围。
