# M0 Architecture

```text
CLI
 ↓
JobService
 ├─ BuildRequest Validator
 ├─ Job State Machine
 └─ OrchestratorStore
       ↓
   SQLite Database
   ├─ jobs
   ├─ events
   └─ schema_migrations
```

## Transaction boundary

Jobの状態更新とEvent追加は、同じSQLite `BEGIN IMMEDIATE` transactionで処理します。

- Jobだけ更新されEventがない
- Eventだけ追加されJobが更新されない

という不整合を防ぎます。

## Writer rule

M0ではコードWriter自体をまだ実装していませんが、Build RequestとConfigの両方で`max_concurrent_writers = 1`を強制しています。

## State restoration

`PAUSED`および`CLOCK_STOPPED`へ遷移するとき、元の状態を`previous_status`へ保存します。`resume`はその状態へ復帰します。
