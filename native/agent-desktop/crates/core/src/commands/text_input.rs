use crate::{AdapterError, AppError, ErrorCode, PlatformAdapter, context::CommandContext};
use serde_json::Value;

pub struct TextInputArgs {
    pub text: String,
    pub window_id: Option<String>,
}

pub fn execute(
    args: TextInputArgs,
    adapter: &dyn PlatformAdapter,
    context: &CommandContext,
) -> Result<Value, AppError> {
    if !context.is_headed() {
        return Err(
            AdapterError::new(ErrorCode::PolicyDenied, "text-input requires --headed")
                .with_disposition(crate::DeliverySemantics::not_delivered())
                .into(),
        );
    }
    let deadline = crate::Deadline::after(super::type_text::default_timeout_ms(&args.text))?;
    let window = args
        .window_id
        .as_deref()
        .map(|id| crate::snapshot::resolve_window(adapter, None, Some(id), deadline))
        .transpose()?;
    let lease = adapter.acquire_interaction_lease(deadline)?;
    Ok(serde_json::to_value(adapter.text_input(
        &args.text,
        window.as_ref(),
        &lease,
    )?)?)
}

#[cfg(test)]
#[path = "text_input_tests.rs"]
mod tests;
