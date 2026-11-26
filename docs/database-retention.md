# SQLite 审计数据库分区与老化设计

## 现状

当前 `gateway.sqlite` 把请求元数据、完整请求正文和响应分块放在同一个 SQLite 数据库中。在线环境报告数据库约 5.4 GB、约 11,600 条请求与 1,227,000 条响应分块；IO wait 在采样窗口达到 37–42%，伴随 swap in/out。`response_chunks.data` 存原始上游响应，是已知的主要大字段；`requests.request_body` 保存完整客户端输入，也可能占用大量空间。数据库在线逐页统计触发超过 30 秒读取，因此精确的各列字节占用尚未确认。

当前 `requests` 有 `created_at`、`client_id` 索引，缺少 `thread_id` 索引。慢查询日志显示按 thread_id 找 project_path 常耗时 10–40 秒。`/admin/quota/analytics` 还会无分页读取、解析全部请求正文和快照；`/admin/stats` 全量聚合所有请求。详情路由用 `SELECT *` 读取正文与 usage。

## 设计原则

- 采用滚动数据库分区，每个分区覆盖连续 7 天（UTC），新请求按创建时间写入对应分区。
- 保留最近 14 天数据；到期后按整分区归档或删除，维护任务每天执行，且删除仅发生在 `partition_end <= now - 14 days` 时。
- 热元数据与大内容拆表：`request_index` 保存 ID、时间、客户端、路径、状态、模型、分组字段、耗时和 token 数；`request_payload` 保存请求正文与 usage JSON；`response_chunks` 保存响应 BLOB。普通列表、统计、认证及分析只访问索引表。只有请求详情读取 payload，只有 chunks API 读取响应数据。
- 每个分区独立 SQLite 文件，避免单个数据库长期增长和全库索引。全局 settings/clients/quota 等小表留在 control 数据库。

## 分区布局

路径示例：

```text
data/control.sqlite
data/requests/2026-11-17.sqlite
data/requests/2026-11-24.sqlite
```

分区起点以 UTC 周期性 7 天窗口确定（epoch 周期），每个文件内含元数据、payload 和 chunk 表。control 数据库维护 `request_partitions(start_at,end_at,path,state)` 注册表。路由按 ID 需要可查全局轻量 `request_locator(id, partition_start)`；时间分页直接根据范围打开对应分区，并按 `created_at DESC, id DESC` 游标分页。跨分区统计只读取窄元数据，并限制在保留窗口内。每个分区的 chunk 主键为 `(request_id, seq)`，外键只在分区内成立。

用户所说“7天1个数据分区、超过14d老化”对应最多三个活跃分区：当前周分区和前两个 7 天分区，其中最老分区可能部分超过 14 天；老化时需按逐行 `created_at` 精确过滤 14 天边界，随后可删除已空分区。若严格只整分区删除，会让数据最多保留 21 天，故建议分区生命周期允许最后一个分区的边界逐行清理。

## 查询调整

- `/admin/requests` 走时间范围 + `(created_at,id)` 游标，不再用深 `OFFSET`；默认时间范围为 14 天。
- `/admin/stats` 仅聚合 14 天热数据；若需累计数据，维护每日窄汇总表，老化分区前将聚合写入汇总表。
- quota analytics 限制在 14 天，先投影 `reasoning_effort` 到窄列，不再扫描或 JSON 解析完整 `request_body`。
- `/admin/requests/:id` 先查 locator 和元数据，按需读取正文；usage JSON 另作显式详情字段。
- `/admin/requests/:id/chunks` 直接通过 locator 定位分区，避免先把大正文 `SELECT *` 读入内存。
- 定期清理过期请求、payload、chunks 和关联 quota 记录；校验 `foreign_keys`，在低峰删除分区文件。删除文件后再低峰执行分区内 `VACUUM`，不要对活跃主库执行全库 VACUUM。

## 迁移与上线步骤

1. 先备份并验证备份；在线执行 `.backup` 到另一块有足够空间的卷，不能复制正在运行的主库文件作为备份。
2. 先部署索引修复与查询瘦身，观察慢 SQL 和 I/O 指标。
3. 在停止写入的维护窗口，使用批量/可恢复迁移程序将最近 14 天记录按 UTC 分区写入新库，分批复制 payload/chunks；旧数据按策略归档或老化。
4. 校验行数、分区边界、随机 request/payload/chunk 内容哈希和外键，再原子切换配置；保留旧库只读回滚窗口。
5. 启用每日老化任务，确保任务幂等、有锁、分批提交、日志记录删除条数和耗时。

不能对现有 5.4 GB 主库直接执行大事务 `ALTER`/迁移/`VACUUM`：当前磁盘和 I/O 状态会带来明显停机风险。先确认备份目的卷有足够空间，再执行离线搬迁。

## 空间测量

运行 `node scripts/db-inspect.mjs /path/to/gateway.sqlite` 会只读输出各表/索引的页占用（SQLite `dbstat` 可用时）和行数。全库 `dbstat` 会读取大量页面，应在备份副本或低峰执行，不要在高 IO wait 时反复扫描生产库。对于列级字节数，可在副本上按表分批 `length(CAST(column AS BLOB))` 汇总；SQLite 没有直接的列空间统计。
