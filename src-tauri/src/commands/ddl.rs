use serde::Serialize;
use tauri::State;

use crate::core::query::{
    table_def_from_meta, ColumnInfo, DdlPlan, EntityPath, FkInfo, NamespacePath, TableDef,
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

#[derive(Serialize)]
pub struct ErdTable {
    pub name: String,
    pub columns: Vec<ColumnInfo>,
    pub foreign_keys: Vec<FkInfo>,
}

/// Snapshot every table's structure in a namespace, for Structure Sync diffing.
/// Reuses `table_def_from_meta` so the shape matches `generate_ddl` exactly.
#[tauri::command]
pub async fn snapshot_table_defs(
    state: State<'_, AppState>,
    profile_id: String,
    namespace: NamespacePath,
) -> Result<Vec<TableDef>, AppError> {
    let conn = state.connection(&profile_id)?;
    let entities = conn.entities(&namespace).await?;
    let mut defs = Vec::new();
    for e in entities.into_iter().filter(|e| e.kind == "table") {
        let meta = conn
            .describe(&EntityPath { namespace: namespace.clone(), name: e.name.clone() })
            .await?;
        defs.push(table_def_from_meta(&e.name, &meta));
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
