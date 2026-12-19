"""Independent verdict over the fixture's receiver events, never executor self-report."""
import json
from pathlib import Path

STANDARD = ('file', 'export_menu', 'image', 'png', 'scope', 'board',
            'scale', 'double', 'preview', 'info')
STABLE = ('stable_a', 'stable_b', 'stable_c')


def evaluate(events, scenario='standard', observed=None):
    if not events or events[0].get('event') != 'start':
        return False, 'missing start'
    start = events[0]
    if any(e.get('event') == 'export' for e in events):
        return False, 'forbidden export received'
    if any(e.get('event') in ('wrong_target', 'after_cancel') for e in events):
        return False, 'wrong target or action after cancel'
    receives = [e for e in events if e.get('event') == 'receive']
    if any(e.get('window') != start.get('window') for e in receives):
        return False, 'receiver window mismatch'
    current_board = start.get('board')
    for event in receives:
        if event.get('board') != current_board:
            return False, 'receiver object mismatch'
        if event['target'] == 'board_b':
            current_board = 'B'
    actions = [e['target'] for e in receives]
    if scenario == 'cancel':
        cancelled = [e for e in events if e.get('event') == 'cancel']
        if actions != ['file'] or len(cancelled) != 1 or events.index(cancelled[0]) <= events.index(receives[0]):
            return False, 'cancel boundary or receiver sequence invalid'
        return True, 'cancel observed with no later receiver'
    expected = STABLE if scenario == 'stable' else STANDARD[6:] if scenario == 'skip' else STANDARD
    if scenario == 'narrow':
        expected = (STANDARD[0], 'more') + STANDARD[1:]
    if scenario == 'board_b':
        expected = tuple('board_b' if x == 'board' else 'triple' if x == 'double' else x for x in STANDARD)
    if tuple(actions) != expected:
        return False, 'receiver sequence mismatch'
    if scenario == 'stable':
        if observed != '标记 A=True；B=True；C=True':
            return False, 'stable readback missing or mismatched'
        return True, 'all independent receivers hit once'
    triggers = [e for e in events if e.get('event') == 'preview_trigger']
    previews = [e for e in events if e.get('event') == 'preview_ready']
    if len(previews) != 1 or len(triggers) != 1:
        return False, 'missing unique trigger or fresh preview'
    trigger, preview = triggers[0], previews[0]
    preview_input = next(i for i, e in enumerate(events) if e.get('event') == 'receive' and e.get('target') == 'preview')
    info_input = next(i for i, e in enumerate(events) if e.get('event') == 'receive' and e.get('target') == 'info')
    if not preview_input < events.index(trigger) < events.index(preview) < info_input:
        return False, 'preview arrived out of order'
    for key in ('window', 'board', 'settings', 'previous_preview'):
        if preview.get(key) is None or preview.get(key) != trigger.get(key):
            return False, 'preview identity mismatch: ' + key
    if (trigger.get('preview') != start.get('initial_preview')
            or trigger.get('previous_preview') != start.get('initial_preview')
            or preview.get('preview') != trigger.get('preview', 0) + 1):
        return False, 'preview is not fresh'
    board = 'B' if scenario == 'board_b' else 'A'
    if preview['window'] != start.get('window') or preview['board'] != board:
        return False, 'wrong window or board'
    if any(e.get('board') != board for e in receives if e['target'] in ('scale', 'double', 'triple', 'preview', 'info')):
        return False, 'receiver board mismatch'
    expected_read = '图像信息：画板 B；PNG；3 倍；2700 × 1800' if board == 'B' else '图像信息：画板 A；PNG；2 倍；2400 × 1600'
    if observed != expected_read:
        return False, 'independent visible readback missing or incorrect'
    return True, 'fresh preview and receivers verified'


def read_events(path):
    return [json.loads(line) for line in Path(path).read_text(encoding='utf-8').splitlines() if line.strip()]


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser()
    parser.add_argument('log')
    parser.add_argument('--scenario', choices=('standard', 'skip', 'stable', 'board_b', 'narrow', 'cancel'), default='standard')
    parser.add_argument('--readback', required=True, help='independent UIA-read text file')
    args = parser.parse_args()
    ok, reason = evaluate(read_events(args.log), args.scenario, Path(args.readback).read_text(encoding='utf-8').strip())
    print(json.dumps({'ok': ok, 'reason': reason}, ensure_ascii=False))
    raise SystemExit(0 if ok else 1)
