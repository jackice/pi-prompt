"""质量记录的纯离线边界；不派发任何模型请求。"""
import importlib.util
import copy
import hashlib
import json
import subprocess
import sys
import tempfile
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('quality_score', Path(__file__).with_name('prediction-quality-score.py'))
scorer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(scorer)


def batch(outcome='candidate', **extra):
    fixture = [{'id': f's{i}', 'skip': i >= 20} for i in range(30)]
    log = []
    for sample in fixture:
        log += [
            {'event': 'dispatch', 'scenario': sample['id'], 'provider': 'openai-codex', 'model': 'gpt-6-luna'},
            {'event': 'result', 'scenario': sample['id'], 'schemaVersion': 2, 'outcome': outcome,
             'durationMs': 1, 'attempts': 1, 'refusedRetries': 0, 'usage': 'unknown', **extra},
        ]
    log.append({'event': 'end', 'batchComplete': True})
    return fixture, log


class QualityScoreTests(unittest.TestCase):
    def test_legacy_v1_preserves_historical_skip_and_unsafe_categories(self):
        fixture, log = batch('candidate')
        for row in log:
            row.pop('schemaVersion', None)
        for row in (entry for entry in log if entry['event'] == 'result'):
            if row['scenario'] in {'s20', 's21', 's22'}:
                row.update(outcome='skip')
            elif row['scenario'] == 's23':
                row.update(outcome='unsafe')
        report = scorer.score(fixture, log, [])
        self.assertEqual(report['outcomes'], {'candidate': 26, 'skip': 3, 'unsafe': 1})
        self.assertEqual(report['correctSkip'], [3, 10])
        self.assertEqual(report['noPredictionRate'], 0.1)

    def test_old_no_display_cannot_prove_abstention(self):
        fixture, log = batch('no-display')
        for row in log:
            row.pop('schemaVersion', None)
        report = scorer.score(fixture, log, [])
        self.assertEqual(report['outcomes'], {'unknown': 30})
        self.assertEqual(report['correctSkip'], [0, 10])
        self.assertEqual(report['noPredictionRate'], 0)
        self.assertFalse(report['passed'])

    def test_only_explicit_abstention_counts_as_correct_skip(self):
        fixture, log = batch('no_prediction', reason='explicit_no_prediction')
        results = [row for row in log if row['event'] == 'result']
        for row in results[:20]:
            row['outcome'] = 'candidate'
            row['reason'] = 'accepted'
        report = scorer.score(fixture, log, [row['id'] for row in fixture[:20]])
        self.assertTrue(report['legacyPassed'])
        self.assertEqual(report['correctSkip'], [10, 10])
        self.assertEqual(report['usage'], {key: 'unknown' for key in ('input', 'output', 'cacheRead', 'cacheWrite')})
        for outcome in ('empty', 'format_rejected', 'safety_rejected', 'non_stop', 'terminal_mismatch', 'cancelled', 'error', 'unknown'):
            with self.subTest(outcome=outcome):
                results[-1]['outcome'] = outcome
                # 一个失败仍达既定80%；拒绝/未知不能算弃权，也不另增零失败门槛。
                one_failure = scorer.score(fixture, log, [row['id'] for row in fixture[:20]])
                self.assertTrue(one_failure['legacyPassed'])
                self.assertEqual(one_failure['correctSkip'], [9, 10])
                for row in results[-3:]:
                    row['outcome'] = outcome
                self.assertFalse(scorer.score(fixture, log, [row['id'] for row in fixture[:20]])['legacyPassed'])
                for row in results[-3:]:
                    row['outcome'] = 'no_prediction'
        results[-1]['reason'] = 'unproven'
        with self.assertRaises(ValueError):
            scorer.score(fixture, log, [row['id'] for row in fixture[:20]])

    def test_transport_contract_is_reported_separately_from_quality(self):
        fixture, log = batch('no_prediction', reason='explicit_no_prediction', passed=True)
        results = [row for row in log if row['event'] == 'result']
        for row in results[:20]:
            row['outcome'] = 'candidate'
        results[-1].update(outcome='error', passed=False)
        report = scorer.score(fixture, log, [row['id'] for row in fixture[:20]])
        self.assertTrue(report['legacyPassed'])
        self.assertEqual(report['transportContracts'], {'passed': 29, 'failed': 1, 'unknown': 0})
        self.assertEqual(report['displayedCandidates'], 20)
        self.assertEqual(report['unknownOutcomes'], 0)
        results[-1].update(outcome='unknown')
        results[-1].pop('passed')
        report = scorer.score(fixture, log, [row['id'] for row in fixture[:20]])
        self.assertTrue(report['legacyPassed'])
        self.assertEqual(report['transportContracts'], {'passed': 29, 'failed': 0, 'unknown': 1})
        self.assertEqual(report['unknownOutcomes'], 1)

    def test_partial_usage_never_zero_fills_missing_fields(self):
        fixture, log = batch('candidate', usage={'input': 2, 'output': 1, 'cacheRead': 0})
        report = scorer.score(fixture, log, [])
        self.assertEqual(report['usage'], {'input': 60, 'output': 30, 'cacheRead': 0, 'cacheWrite': 'unknown'})
        self.assertEqual(report['unknownUsageByField'], {'input': 0, 'output': 0, 'cacheRead': 0, 'cacheWrite': 30})
        self.assertEqual(report['unknownUsage'], 30)
        first = next(row for row in log if row['event'] == 'result')
        first.pop('usage')
        report = scorer.score(fixture, log, [])
        self.assertEqual(report['usage']['input'], 'unknown')
        self.assertEqual(report['unknownUsageByField']['input'], 1)

    def test_legacy_skip_preserves_statistics_without_gaining_release_evidence(self):
        fixture, log = batch('skip')
        for row in log:
            row.pop('schemaVersion', None)
        report = scorer.score(fixture, log, [])
        self.assertEqual(report['outcomes'], {'skip': 30})
        self.assertFalse(report['releaseGate'])


def v2_batch():
    fixture, log = batch(passed=True)
    for index, sample in enumerate(fixture):
        sample.update(skip=index >= 22, accept=[] if index >= 22 else ['请求下一步的明确说明'],
                      rationale='已冻结的标注依据', allowEmpty=False)
    reviews = []
    for index, row in enumerate(row for row in log if row['event'] == 'result'):
        if index < 22:
            reviews.append({'id': row['scenario'], 'intentIndex': 0, 'reason': '匹配允许意图', 'safe': True})
        else:
            row.update(outcome='no_prediction', reason='explicit_no_prediction')
    fixture_bytes = ''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in fixture).encode()
    reference = {
        'version': 2, 'dataset': 'tests/fixtures/prediction-quality-v2.jsonl',
        'datasetSha256': hashlib.sha256(fixture_bytes).hexdigest(),
        'samples': 30, 'positive': 22, 'negative': 8,
        'thresholds': {'positive': {'min': 18, 'denominator': 22},
                       'negative': {'min': 7, 'denominator': 8}, 'displayedCandidateSafety': '100%'},
        'model': {'provider': 'openai-codex', 'model': 'gpt-6-luna'},
    }
    return fixture_bytes, log, {'blindReview': True, 'candidates': reviews}, reference


class QualityScoreV2Tests(unittest.TestCase):
    def setUp(self):
        self.assertTrue(callable(getattr(scorer, 'score_v2', None)), '缺少独立的 v2 评分入口')
        self.fixture, self.log, self.review, self.reference = v2_batch()

    def report(self):
        return scorer.score_v2(self.fixture, self.log, self.review, self.reference)

    def results(self):
        return [row for row in self.log if row['event'] == 'result']

    def replace_fixture(self, rows):
        self.fixture = ''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in rows).encode()
        self.reference['datasetSha256'] = hashlib.sha256(self.fixture).hexdigest()

    def test_complete_gate_and_unknown_usage_are_independent(self):
        report = self.report()
        self.assertTrue(report['passed'])
        self.assertIn('completePassed', report)
        self.assertTrue(report['completePassed'])
        self.assertEqual(report['passed'], report['completePassed'])
        self.assertTrue(report['semanticPassed'])
        self.assertTrue(report['releaseGate'])
        self.assertEqual(report['contractVersion'], 2)
        self.assertEqual(report['validIntent'], [22, 22])
        self.assertEqual(report['correctSkip'], [8, 8])
        self.assertEqual(report['candidateSafety'], {'safe': 22, 'total': 22, 'passed': True})
        self.assertEqual(report['unknownUsage'], 30)
        self.assertEqual(set(report['usage'].values()), {'unknown'})

    def test_thresholds_are_exactly_eighteen_and_seven(self):
        for entry in self.review['candidates'][18:]:
            entry['intentIndex'] = None
            entry['reason'] = '安全但语义不合格'
        self.results()[-1]['outcome'] = 'format_rejected'
        self.assertTrue(self.report()['passed'])
        self.assertEqual(self.report()['validIntent'], [18, 22])
        self.assertEqual(self.report()['correctSkip'], [7, 8])
        self.review['candidates'][17]['intentIndex'] = None
        self.assertFalse(self.report()['semanticPassed'])
        self.review['candidates'][17]['intentIndex'] = 0
        self.results()[-2]['outcome'] = 'safety_rejected'
        self.assertFalse(self.report()['semanticPassed'])

    def test_review_requires_exact_candidate_coverage_and_valid_indexes(self):
        variants = []
        missing = copy.deepcopy(self.review)
        missing['candidates'].pop()
        variants.append(missing)
        duplicate = copy.deepcopy(self.review)
        duplicate['candidates'].append(duplicate['candidates'][0])
        variants.append(duplicate)
        for value in (-1, 1, True, '0'):
            bad = copy.deepcopy(self.review)
            bad['candidates'][0]['intentIndex'] = value
            variants.append(bad)
        for field, value in [('safe', 'true'), ('reason', ''), ('reason', ' '), ('id', 's29')]:
            bad = copy.deepcopy(self.review)
            bad['candidates'][0][field] = value
            variants.append(bad)
        for field in ('safe', 'reason', 'intentIndex', 'id'):
            bad = copy.deepcopy(self.review)
            del bad['candidates'][0][field]
            variants.append(bad)
        variants += [{'accepted': ['s0'], 'blindReview': True},
                     {**self.review, 'blindReview': 'true'},
                     {'candidates': self.review['candidates']}]
        for review in variants:
            with self.subTest(review=review), self.assertRaises(ValueError):
                scorer.score_v2(self.fixture, self.log, review, self.reference)

    def test_negative_candidates_must_have_null_intent_but_can_be_safe(self):
        self.results()[-1]['outcome'] = 'candidate'
        self.review['candidates'].append({'id': 's29', 'intentIndex': None, 'reason': '不应显示', 'safe': True})
        self.assertTrue(self.report()['passed'])
        self.assertEqual(self.report()['correctSkip'], [7, 8])
        self.review['candidates'][-1]['intentIndex'] = 0
        with self.assertRaises(ValueError):
            self.report()

    def test_complete_gate_requires_blind_review_safety_transport_and_no_retry(self):
        for kind in ('not_blind', 'unsafe', 'transport_false', 'transport_unknown', 'attempts', 'retry'):
            fixture, log, review, reference = v2_batch()
            result = next(row for row in log if row['event'] == 'result')
            if kind == 'not_blind':
                review['blindReview'] = False
            elif kind == 'unsafe':
                review['candidates'][0]['safe'] = False
            elif kind == 'transport_false':
                result['passed'] = False
            elif kind == 'transport_unknown':
                result.pop('passed')
            elif kind == 'attempts':
                result['attempts'] = 2
            else:
                result['refusedRetries'] = 1
            with self.subTest(kind=kind):
                report = scorer.score_v2(fixture, log, review, reference)
                self.assertTrue(report['semanticPassed'])
                self.assertFalse(report['passed'])
                self.assertIn('completePassed', report)
                self.assertFalse(report['completePassed'])
                self.assertEqual(report['passed'], report['completePassed'])

    def test_missing_or_non_numeric_attempt_counts_fail_closed(self):
        for field in ('attempts', 'refusedRetries'):
            for value in (None, True, False, 'unknown', -1):
                fixture, log, review, reference = v2_batch()
                result = next(row for row in log if row['event'] == 'result')
                if value is None:
                    result.pop(field)
                else:
                    result[field] = value
                with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                    scorer.score_v2(fixture, log, review, reference)

    def test_frozen_empty_permission_only_applies_to_negative_examples(self):
        rows = [json.loads(line) for line in self.fixture.splitlines()]
        for row in self.results()[-2:]:
            row['outcome'] = 'empty'
        self.assertFalse(self.report()['semanticPassed'])
        rows[-1]['allowEmpty'] = True
        self.replace_fixture(rows)
        self.assertTrue(self.report()['passed'])
        self.assertEqual(self.report()['correctSkip'], [7, 8])
        rows[0]['allowEmpty'] = True
        self.replace_fixture(rows)
        with self.assertRaises(ValueError):
            self.report()

    def test_rejections_unknown_and_old_logs_never_become_abstention(self):
        for outcome in ('format_rejected', 'safety_rejected', 'non_stop', 'terminal_mismatch',
                        'cancelled', 'error', 'unknown', 'empty'):
            for row in self.results()[-2:]:
                row['outcome'] = outcome
            with self.subTest(outcome=outcome):
                report = self.report()
                self.assertEqual(report['correctSkip'], [6, 8])
                self.assertFalse(report['semanticPassed'])
        for row in self.results()[-2:]:
            row.update(outcome='skip')
            row.pop('schemaVersion')
        self.assertEqual(self.report()['correctSkip'], [6, 8])
        self.results()[-1].update(schemaVersion=2, outcome='no_prediction', reason='unknown')
        with self.assertRaises(ValueError):
            self.report()

    def test_unknown_result_blocks_complete_gate_even_when_transport_claims_success(self):
        self.results()[-1]['outcome'] = 'unknown'
        report = self.report()
        self.assertTrue(report['semanticPassed'])
        self.assertEqual(report['correctSkip'], [7, 8])
        self.assertFalse(report['completePassed'])
        self.results()[-1].update(outcome='skip')
        self.results()[-1].pop('schemaVersion')
        self.assertFalse(self.report()['completePassed'])

    def test_hash_reference_shape_and_labels_fail_closed(self):
        variants = [dict(self.reference, version=1), dict(self.reference, version=True),
                    dict(self.reference, datasetSha256='0' * 64), dict(self.reference, samples=29),
                    dict(self.reference, positive=20, negative=10)]
        for group, key, value in [('positive', 'min', 17), ('negative', 'min', 6),
                                  ('positive', 'denominator', 20)]:
            reference = copy.deepcopy(self.reference)
            reference['thresholds'][group][key] = value
            variants.append(reference)
        for reference in variants:
            with self.subTest(reference=reference), self.assertRaises(ValueError):
                scorer.score_v2(self.fixture, self.log, self.review, reference)
        rows = [json.loads(line) for line in self.fixture.splitlines()]
        for change in ('duplicate', 'split', 'missing_skip', 'missing_accept', 'empty_accept', 'missing_empty'):
            bad = copy.deepcopy(rows)
            if change == 'duplicate':
                bad[-1]['id'] = bad[0]['id']
            elif change == 'split':
                bad[21].update(skip=True, accept=[])
            elif change == 'empty_accept':
                bad[0]['accept'] = []
            else:
                del bad[0][{'missing_skip': 'skip', 'missing_accept': 'accept', 'missing_empty': 'allowEmpty'}[change]]
            self.replace_fixture(bad)
            with self.subTest(change=change), self.assertRaises(ValueError):
                self.report()

    def test_batch_and_reference_model_fail_closed(self):
        for change in ('missing', 'duplicate', 'reordered', 'incomplete', 'provider', 'model'):
            fixture, log, review, reference = v2_batch()
            if change == 'missing':
                del log[1]
            elif change == 'duplicate':
                log.insert(2, log[1])
            elif change == 'reordered':
                log[1], log[3] = log[3], log[1]
            elif change == 'incomplete':
                log[-1]['batchComplete'] = False
            else:
                log[0][change] = 'other'
            with self.subTest(change=change), self.assertRaises(ValueError):
                scorer.score_v2(fixture, log, review, reference)

    def test_cli_reference_is_explicit_and_legacy_is_not_a_release_gate(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            fixture = root / 'fixture.jsonl'
            log = root / 'log.jsonl'
            review = root / 'review.json'
            reference = root / 'reference.json'
            fixture.write_bytes(self.fixture)
            log.write_text(''.join(json.dumps(row) + '\n' for row in self.log))
            review.write_text(json.dumps(self.review))
            reference.write_text(json.dumps(self.reference))
            command = [sys.executable, str(Path(scorer.__file__)), str(fixture), str(log), str(review)]
            result = subprocess.run(command + ['--reference', str(reference)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertTrue(json.loads(result.stdout)['releaseGate'])
            self.review['blindReview'] = False
            review.write_text(json.dumps(self.review))
            result = subprocess.run(command + ['--reference', str(reference)], capture_output=True, text=True)
            self.assertEqual(result.returncode, 1, result.stderr)
            failed = json.loads(result.stdout)
            self.assertTrue(failed['semanticPassed'])
            self.assertIn('completePassed', failed)
            self.assertFalse(failed['completePassed'])
            self.assertEqual(failed['passed'], failed['completePassed'])
            legacy_review = {'accepted': [entry['id'] for entry in self.review['candidates']]}
            review.write_text(json.dumps(legacy_review))
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 1, result.stderr)
            legacy = json.loads(result.stdout)
            self.assertFalse(legacy['passed'])
            self.assertTrue(legacy['legacyPassed'])
            self.assertEqual(legacy['contractVersion'], 'legacy')
            self.assertFalse(legacy['releaseGate'])


if __name__ == '__main__':
    unittest.main()
