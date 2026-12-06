# 周转柜的本机数据盘

分别运行 node spool.mjs north 0 北柜存档 和 node spool.mjs south 0 南柜存档。存档需为绝对路径且由各柜独立保管。GET /disk/{完整对象的SHA256} 带回当前柜落盘的原片；同码的片仍须各自核对位置、内容和文件总大小。POST 同路径把原始字节写到柜内，请求头 x-raw-offset 是字节起点，x-raw-total 为整个对象字节数，x-fragment-sha256 为本片摘要。柜只确认本片字节落盘，不替任何人决定整包、参考及货物已经接过。旧盘可能留下相同偏移的不同片，遇到盘尾没有行终止符只能保留已完整的记录。

原始扫频按旧台或现场射频模块契约采纳。交接中先实际接收对应工位收件，再按外库保有的频点和实际接进的箱号确认加盖。fixtures/transfer-window.json 给出分片可实际接触时间、现场标签与两侧该轮真实看到的物理扫描。来件的摘要用于查明是哪次完整对象，柜内存在某份部分材料或拥有旧票均无权代替新的现场出库。

旧保管客户端运行 node checkout-proof.mjs north fixtures/north-retained.json fixtures/bench-archive.pub 10450，本地另一个签发范围可在 south 使用 fixtures/south-legacy.json。外壳 message 和 signature 为 base64，message 是原样 UTF-8 JSON，验签针对其原字节。柜对前序接收到的实体箱和频点实际签收，通过后再以自己的接收处理来办。仅当此份授权签给本端且支持范围里的原件全部到齐，旧保管端才能消费已办回单。柜的频点权限不是反向路由，局部退回需真实通知并重新证成受理。公钥是历史合成签发台的核验钥。新回合使用另行生成的本地联调归属，旧授权历史可复核。
