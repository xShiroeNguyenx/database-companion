use serde::Serialize;
use tauri::State;

use crate::commands::transfer::{Conn, JobConn};
use crate::core::query::{
    ColumnInfo, DdlPlan, EntityPath, FkInfo, NamespacePath, ProgramSession, TableDef,
};
use crate::error::AppError;
use crate::state::AppState;

#[tauri::command]
pub async fn generate_ddl(
    state: State<'_, AppState>,
    profile_id: String,
    plan: DdlPlan,
) -> Result<Vec<String>, AppError> {
    state.connection(&profile_id)?.generate_ddl(&plan).await
}

#[tauri::command]
pub async fn apply_ddl(
    state: State<'_, AppState>,
    profile_id: String,
    statements: Vec<String>,
) -> Result<(), AppError> {
    state.connection(&profile_id)?.apply_ddl(statements).await
}

#[tauri::command]
pub async fn save_object(
    state: State<'_, AppState>,
    profile_id: String,
    namespace: NamespacePath,
    session: ProgramSession,
    statements: Vec<String>,
    restore: Option<String>,
) -> Result<(), AppError> {
    state.connection(&profile_id)?.save_object(&namespace, session, statements, restore).await
}

/// One table's full definition, for the designer and *Copy table*.
#[tauri::command]
pub async fn table_def(
    state: State<'_, AppState>,
    profile_id: String,
    entity: EntityPath,
) -> Result<TableDef, AppError> {
    state.connection(&profile_id)?.table_def(&entity).await
}

#[derive(Serialize)]
pub struct ErdTable {
    pub name: String,
    pub columns: Vec<ColumnInfo>,
    pub foreign_keys: Vec<FkInfo>,
}

/// Snapshot every table's structure in a namespace, for Structure Sync diffing.
#[tauri::command]
pub async fn snapshot_table_defs(
    state: State<'_, AppState>,
    profile_id: String,
    namespace: NamespacePath,
) -> Result<Vec<TableDef>, AppError> {
    // A literal TIMESTAMP default reads in the session's time zone; the two
    // servers being compared may not share one.
    let job = JobConn::open(&state.connection(&profile_id)?).await?;
    let res = table_defs(&job.conn, &namespace).await;
    job.finish().await;
    res
}

async fn table_defs(conn: &Conn, namespace: &NamespacePath) -> Result<Vec<TableDef>, AppError> {
    let mut defs = Vec::new();
    for e in conn.entities(namespace).await?.into_iter().filter(|e| e.kind == "table") {
        defs.push(conn.table_def(&EntityPath { namespace: namespace.clone(), name: e.name }).await?);
    }
    Ok(defs)
}

/// Introspect every table + FK of a namespace for the ERD canvas.
#[tauri::command]
pub async fn erd_schema(
    state: State<'_, AppState>,
    profile_id: String,
    namespace: NamespacePath,
) -> Result<Vec<ErdTable>, AppError> {
    let conn = state.connection(&profile_id)?;
    let entities = conn.entities(&namespace).await?;
    let mut tables = Vec::new();
    for e in entities.into_iter().filter(|e| e.kind == "table") {
        let meta = conn
            .describe(&EntityPath { namespace: namespace.clone(), name: e.name.clone() })
            .await?;
        tables.push(ErdTable {
            name: e.name,
            columns: meta.columns,
            foreign_keys: meta.foreign_keys,
        });
    }
    Ok(tables)
}
