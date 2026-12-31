// The database engine names the system map looks for. Kept here because vendor names stay inside the adapters.
/** Alternation of the engine words a connection setting name may carry. */
export const ENGINE = "DATABASE|DB|POSTGRES|POSTGRESQL|PG|MYSQL|MARIADB|MONGO|MONGODB|REDIS|MSSQL|SQLSERVER|ORACLE|SQLITE|JDBC|CLICKHOUSE|CASSANDRA|SNOWFLAKE";
/** A schema file that declares a document database, which has no tables. */
export const DOCUMENT_SCHEMA = /\bprovider\s*=\s*"mongodb"/;
