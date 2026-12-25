use crate::core::ai::AiProvider;
use crate::error::AppError;

const SERVICE: &str = "database-companion";

/// Passwords live in the OS credential store (Windows Credential Manager),
/// keyed by profile id. The ~2.5 KB Windows blob limit is plenty for
/// passwords; never store key files here — keep their *paths* in the profile.
pub fn set_password(profile_id: &str, password: &str) -> Result<(), AppError> {
    keyring::Entry::new(SERVICE, profile_id)?.set_password(password)?;
    Ok(())
}

pub fn get_password(profile_id: &str) -> Result<Option<String>, AppError> {
    match keyring::Entry::new(SERVICE, profile_id)?.get_password() {
        Ok(p) => Ok(Some(p)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

pub fn delete_password(profile_id: &str) {
    if let Ok(entry) = keyring::Entry::new(SERVICE, profile_id) {
        let _ = entry.delete_credential();
    }
}

/// SSH secret (password or key passphrase) for a profile, stored under a
/// separate `{id}:ssh` account so it never collides with the DB password.
fn ssh_account(profile_id: &str) -> String {
    format!("{profile_id}:ssh")
}

pub fn set_ssh_secret(profile_id: &str, secret: &str) -> Result<(), AppError> {
    keyring::Entry::new(SERVICE, &ssh_account(profile_id))?.set_password(secret)?;
    Ok(())
}

pub fn get_ssh_secret(profile_id: &str) -> Result<Option<String>, AppError> {
    match keyring::Entry::new(SERVICE, &ssh_account(profile_id))?.get_password() {
        Ok(p) => Ok(Some(p)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

pub fn delete_ssh_secret(profile_id: &str) {
    if let Ok(entry) = keyring::Entry::new(SERVICE, &ssh_account(profile_id)) {
        let _ = entry.delete_credential();
    }
}

/// Keys of the AI providers. A profile id is a UUID, so `ai:…` is never one.
fn ai_entry(provider: AiProvider) -> Result<keyring::Entry, AppError> {
    Ok(keyring::Entry::new(SERVICE, &format!("ai:{}", provider.id()))?)
}

pub fn get_ai_key(provider: AiProvider) -> Result<Option<String>, AppError> {
    match ai_entry(provider)?.get_password() {
        Ok(p) => Ok(Some(p)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// Read back before it counts as saved: the caller deletes its own copy next.
pub fn set_ai_key(provider: AiProvider, key: &str) -> Result<(), AppError> {
    ai_entry(provider)?.set_password(key)?;
    if get_ai_key(provider)?.as_deref() != Some(key) {
        return Err(AppError::Keyring("the key was not kept".into()));
    }
    Ok(())
}

pub fn delete_ai_key(provider: AiProvider) -> Result<(), AppError> {
    match ai_entry(provider)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(e.into()),
    }
}
