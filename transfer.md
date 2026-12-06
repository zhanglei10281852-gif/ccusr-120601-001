# 周转柜的本机数据盘

分别运行 node spool.mjs north 0 北柜存档 和 node spool.mjs south 0 南柜存档。存档需为绝对路径且由各柜独立保管。GET /disk/{完整对象的SHA256} 带回当前柜落盘的原片；同码的片仍须各自核对位置、内容和文件总大小。POST 同路径把原始字节写到柜内，请求头 x-raw-offset 是字节起点，x-raw-total 为整个对象字节数，x-fragment-sha256 为本片摘要。柜只确认本片字节落盘，不替任何人决定整包、参考及货物已经接过。旧盘可能留下相同偏移的不同片，遇到盘尾没有行终止符只能保留已完整的记录。

原始扫频按旧台或现场射频模块契约采纳。交接中先实际接收对应工位收件，再按外库保有的频点和实际接进的箱号确认加盖。fixtures/transfer-window.json 给出分片可实际接触时间、现场标签与两侧该轮真实看到的物理扫描。来件的摘要用于查明是哪次完整对象，柜内存在某份部分材料或拥有旧票均无权代替新的现场出库。

旧保管客户端运行 node checkout-proof.mjs north fixtures/north-retained.json fixtures/bench-archive.pub 10450，本地另一个签发范围可在 south 使用 fixtures/south-legacy.json。外壳 message 和 signature 为 base64，message 是原样 UTF-8 JSON，验签针对其原字节。柜对前序接收到的实体箱和频点实际签收，通过后再以自己的接收处理来办。仅当此份授权签给本端且支持范围里的原件全部到齐，旧保管端才能消费已办回单。柜的频点权限不是反向路由，局部退回需真实通知并重新证成受理。公钥是历史合成签发台的核验钥。新回合使用另行生成的本地联调归属，旧授权历史可复核。

南端新箱的已有历史包是 fixtures/south-replacement.json，柜应另在本地收到。archive 固定链路在柜来件的单独时标上起作用，不能把授权文件的字节算入车载接触容量。独立定位架可以从 node rack.mjs south-L4 0 柜台盘路径 启动，也可以单独起 south-L7。接口为 TCP JSON 行，kind=probe 查看本地物态；kind 为 open、lift、lock-adapter、seat 的动作带本机 boot 和本次 ref。实体从架取走要给 box 与独立 beam_contact=clear；换夹具需实体不在且给实际 orientation 和 width；seat 需同一朝向且包宽不超过当前夹持，并带 box。单只挡板状态无法代表空架。启动代变化后查旧动作及当前实物再办理下一件，任一旧 ref 保留原来件。

南柜可用 node cabinet-return.mjs 0 南柜存档路径 定位架端口 开启现场登记入口。POST /cabinet/south/register 带 box、image_sha256、rack_receipt 和 frequencies，定位架本人回读实际装入该箱的同号接点才保存新卡。卡位实登记不等同于正式放行。老的 POST /cabinet/south 同样可写实际领货回单，此时按各箱实登记的点位和卡哈希验收。BX-18 的卡以及独立阈值在 rack-window.json，根据新驻留结果和独立工位回读形成下一步，旧档案照常可读。
