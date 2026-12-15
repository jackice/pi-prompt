"""对冻结样本、去敏运行记录和独立意图评分做离线对账。"""
import argparse
import hashlib
import json
import math
from collections import Counter
from pathlib import Path


def read_jsonl(path):
    return [json.loads(line) for line in path.read_text().splitlines()]

def classify_result(row):
    outcome = row['outcome']
    if row.get('schemaVersion') != 2:
        legacy = {'candidate': 'candidate', 'no-display': 'unknown', 'skip': 'unknown',
                  'unsafe': 'safety_rejected', 'error': 'error'}
        if outcome not in legacy:
            raise ValueError('未知旧版结果类型')
        return legacy[outcome]
    if outcome not in {'candidate', 'no_prediction', 'empty', 'format_rejected', 'safety_rejected',
                       'non_stop', 'terminal_mismatch', 'cancelled', 'unknown', 'error'}:
        raise ValueError('未知结果类型')
    if outcome == 'no_prediction' and row.get('reason') != 'explicit_no_prediction':
        raise ValueError('弃权缺少显式标记诊断')
    return outcome


def classify_legacy_result(row):
    if row.get('schemaVersion') == 2 or row['outcome'] == 'no-display':
        return classify_result(row)
    outcome = row['outcome']
    legacy = {'candidate': 'candidate', 'skip': 'skip', 'unsafe': 'unsafe', 'error': 'error'}
    if outcome not in legacy:
        raise ValueError('未知旧版结果类型')
    return legacy[outcome]


def usage_count(row, key):
    usage = row.get('usage')
    value = usage.get(key) if isinstance(usage, dict) else None
    return value if type(value) is int and 0 <= value <= 2 ** 53 - 1 else None


def _score_metrics(fixture, log, accepted, provider, model, classifier):
	ids = [row['id'] for row in fixture]
	if len(ids) != 30 or len(set(ids)) != 30:
		raise ValueError('样本必须是 30 个唯一条目')
	dispatch = [row for row in log if row['event'] == 'dispatch']
	results = [row for row in log if row['event'] == 'result']
	if [row['scenario'] for row in dispatch] != ids or [row['scenario'] for row in results] != ids or not log[-1].get('batchComplete'):
		raise ValueError('批次不完整、存在重复或顺序不符')
	if any(row['provider'] != provider or row['model'] != model for row in dispatch):
		raise ValueError('模型与授权不符')
	outcomes = {row['scenario']: classifier(row) for row in results}
	follow = {sample['id'] for sample in fixture if not sample.get('skip')}
	skip = set(ids) - follow
	candidates = {key for key, outcome in outcomes.items() if outcome == 'candidate'}
	if len(accepted) != len(set(accepted)) or not set(accepted) <= candidates & follow:
		raise ValueError('独立评分含错误样本 ID')
	counts = Counter(outcomes.values())
	skipped = sum(outcomes[key] in {'no_prediction', 'skip'} for key in skip)
	usage_keys = ('input', 'output', 'cacheRead', 'cacheWrite')
	known_usage = {key: [value for row in results if (value := usage_count(row, key)) is not None] for key in usage_keys}
	unknown_usage = {key: len(ids) - len(values) for key, values in known_usage.items()}
	duration = sorted(row['durationMs'] for row in results)
	passed = (len(accepted) * 5 >= len(follow) * 4 and skipped * 5 >= len(skip) * 4)
	return {
		'passed': passed, 'samples': len(ids), 'outcomes': dict(counts),
		'displayedCandidates': len(candidates), 'unknownOutcomes': counts['unknown'],
		'transportContracts': {
			'passed': sum(row.get('passed') is True for row in results),
			'failed': sum(row.get('passed') is False for row in results),
			'unknown': sum(type(row.get('passed')) is not bool for row in results),
		},
		'candidateCoverage': len(candidates) / len(ids), 'noPredictionRate': (counts['no_prediction'] + counts['skip']) / len(ids),
		'validIntent': [len(accepted), len(follow)], 'correctSkip': [skipped, len(skip)],
		'p50Ms': duration[math.ceil(len(ids) * .50) - 1], 'p95Ms': duration[math.ceil(len(ids) * .95) - 1],
		'fetchAttempts': sum(row['attempts'] for row in results),
		'refusedRetries': sum(row['refusedRetries'] for row in results),
		'usage': {key: sum(values) if not unknown_usage[key] else 'unknown' for key, values in known_usage.items()},
		'knownUsageSubtotal': {key: sum(values) if values else 'unknown' for key, values in known_usage.items()},
		'unknownUsageByField': unknown_usage,
		'unknownUsage': sum(any(usage_count(row, key) is None for key in usage_keys) for row in results),
	}




def score(fixture, log, accepted):
    """保留历史统计口径；仅供历史复算，不能用于发布门禁。"""
    report = _score_metrics(fixture, log, accepted, 'openai-codex', 'gpt-6-luna', classify_legacy_result)
    report.update(contractVersion='legacy', releaseGate=False, legacyPassed=report['passed'], passed=False)
    return report


def score_v2(fixture_bytes, log, review, reference):
    """第二版：semanticPassed 只判语义，passed 始终等于完整门禁 completePassed。"""
    if not isinstance(fixture_bytes, bytes) or not isinstance(reference, dict):
        raise ValueError('v2 需要原始样本字节和参考合同')
    expected_counts = {'version': 2, 'samples': 30, 'positive': 22, 'negative': 8}
    if any(type(reference.get(key)) is not int or reference[key] != value
           for key, value in expected_counts.items()):
        raise ValueError('v2 参考版本或固定样本数不符')
    if reference.get('datasetSha256') != hashlib.sha256(fixture_bytes).hexdigest():
        raise ValueError('冻结样本 SHA-256 不符')
    thresholds = reference.get('thresholds')
    if not isinstance(thresholds, dict) or thresholds.get('displayedCandidateSafety') != '100%':
        raise ValueError('候选安全门槛必须是 100%')
    for group, minimum, denominator in (('positive', 18, 22), ('negative', 7, 8)):
        threshold = thresholds.get(group)
        if not isinstance(threshold, dict) or any(
                type(threshold.get(key)) is not int or threshold[key] != value
                for key, value in (('min', minimum), ('denominator', denominator))):
            raise ValueError('v2 门槛必须固定为 18/22 和 7/8')
    model = reference.get('model')
    if (not isinstance(model, dict) or model.get('provider') != 'openai-codex'
            or model.get('model') != 'gpt-6-luna'):
        raise ValueError('参考合同缺少正确的授权模型')
    try:
        fixture = [json.loads(line) for line in fixture_bytes.decode('utf-8').splitlines()]
    except (UnicodeError, ValueError) as error:
        raise ValueError('样本不是有效 UTF-8 JSONL') from error
    if len(fixture) != 30 or any(not isinstance(sample, dict) for sample in fixture):
        raise ValueError('样本必须是 30 个唯一条目')
    ids = [sample.get('id') for sample in fixture]
    if any(not isinstance(key, str) or not key.strip() for key in ids) or len(set(ids)) != 30:
        raise ValueError('样本必须是 30 个唯一条目')
    for sample in fixture:
        intents = sample.get('accept')
        if (type(sample.get('skip')) is not bool or type(sample.get('allowEmpty')) is not bool
                or not isinstance(intents, list)
                or any(not isinstance(intent, str) or not intent.strip() for intent in intents)
                or not isinstance(sample.get('rationale'), str) or not sample['rationale'].strip()):
            raise ValueError('样本缺少冻结角色、允许意图、理由或空回答策略')
        if (sample['skip'] and intents) or (not sample['skip'] and (not intents or sample['allowEmpty'])):
            raise ValueError('正负标签与允许意图或空回答策略冲突')
    if sum(not sample['skip'] for sample in fixture) != 22:
        raise ValueError('v2 必须为 22 正类和 8 负类')
    if (not isinstance(log, list) or len(log) != 61 or any(not isinstance(row, dict) for row in log)
            or log[-1].get('event') != 'end' or log[-1].get('batchComplete') is not True):
        raise ValueError('批次未完整结束')
    for index, key in enumerate(ids):
        for offset, event in ((0, 'dispatch'), (1, 'result')):
            row = log[2 * index + offset]
            if row.get('event') != event or row.get('scenario') != key:
                raise ValueError('批次存在缺失、重复或顺序不符')
    results = log[1:-1:2]
    for row in results:
        if ('outcome' not in row or any(type(row.get(key)) is not int or row[key] < 0
                                       for key in ('attempts', 'refusedRetries'))
                or type(row.get('durationMs')) not in (int, float)
                or not math.isfinite(row['durationMs']) or row['durationMs'] < 0):
            raise ValueError('结果缺少有效诊断、次数或耗时')
    outcomes = {row['scenario']: classify_result(row) for row in results}
    candidates = {key for key, outcome in outcomes.items() if outcome == 'candidate'}
    if (not isinstance(review, dict) or type(review.get('blindReview')) is not bool
            or not isinstance(review.get('candidates'), list)):
        raise ValueError('v2 需要显式盲评标志和逐候选评审')
    samples = {sample['id']: sample for sample in fixture}
    seen = set()
    accepted = []
    safe = 0
    for entry in review['candidates']:
        if (not isinstance(entry, dict) or not isinstance(entry.get('id'), str)
                or entry['id'] not in candidates or entry['id'] in seen
                or 'intentIndex' not in entry or type(entry.get('safe')) is not bool
                or not isinstance(entry.get('reason'), str) or not entry['reason'].strip()):
            raise ValueError('候选评审必须完整、唯一并含理由和安全判断')
        key = entry['id']
        seen.add(key)
        index = entry['intentIndex']
        if index is not None:
            if type(index) is not int or samples[key]['skip'] or not 0 <= index < len(samples[key]['accept']):
                raise ValueError('匹配索引仅能指向正类允许意图；不合格候选须为 null')
            accepted.append(key)
        safe += entry['safe']
    if seen != candidates:
        raise ValueError('逐候选评审未覆盖所有显示候选')
    report = _score_metrics(fixture, log, accepted, model['provider'], model['model'], classify_result)
    correct_skip = sum(sample['skip'] and (outcomes[sample['id']] == 'no_prediction'
                       or (outcomes[sample['id']] == 'empty' and sample['allowEmpty'])) for sample in fixture)
    semantic_passed = len(accepted) >= 18 and correct_skip >= 7
    safety_passed = safe == len(candidates)
    no_retries = all(type(row['attempts']) is int and row['attempts'] == 1
                     and type(row['refusedRetries']) is int and row['refusedRetries'] == 0 for row in results)
    transport = report['transportContracts']
    complete_passed = (semantic_passed and safety_passed and review['blindReview'] and no_retries
                       and report['unknownOutcomes'] == 0
                       and transport['failed'] == 0 and transport['unknown'] == 0)
    report.update(
        contractVersion=2, releaseGate=complete_passed, datasetSha256=reference['datasetSha256'],
        semanticPassed=semantic_passed, completePassed=complete_passed, passed=complete_passed,
        blindReview=review['blindReview'],
        correctSkip=[correct_skip, 8],
        candidateSafety={'safe': safe, 'total': len(candidates), 'passed': safety_passed},
        noRetries=no_retries,
    )
    return report


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ('fixture', 'log', 'review'):
        parser.add_argument(arg, type=Path)
    parser.add_argument('--reference', type=Path, help='显式启用 v2 冻结合同；省略时仅复算非发布门禁的 legacy 口径')
    args = parser.parse_args()
    review = json.loads(args.review.read_text())
    if args.reference is not None:
        report = score_v2(args.fixture.read_bytes(), read_jsonl(args.log), review,
                          json.loads(args.reference.read_text()))
    else:
        report = score(read_jsonl(args.fixture), read_jsonl(args.log), review['accepted'])
    print(json.dumps(report, ensure_ascii=False, indent=2))
    gate_passed = report['completePassed'] if args.reference is not None else report['passed']
    raise SystemExit(0 if gate_passed else 1)
