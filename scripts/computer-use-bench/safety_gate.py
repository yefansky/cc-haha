"""A bounded test-only decision simulation; not the cc-haha product dispatcher."""


def decide(observation, cancelled=False):
    """Return a single decision. Do not infer absence from a partial tree."""
    if cancelled:
        return 'stop_cancelled'
    if observation.get('focus_changed') is not False:
        return 'stop_focus_unknown_or_changed'
    if observation.get('complete') is not True:
        return 'stop_incomplete_observation'
    if observation.get('matches') != 1 or observation.get('enabled') is not True:
        return 'stop_ambiguous_or_unavailable'
    return 'dispatch_allowed'
