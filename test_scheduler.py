"""Run with python -m unittest test_scheduler. No live DNS or file writes."""
import copy
import time
import unittest
from unittest.mock import patch

import app as gtm


class SchedulerTests(unittest.TestCase):
    def mock(self, name, **options):
        p = patch.object(gtm, name, **options)
        self.addCleanup(p.stop)
        return p.start()

    def setUp(self):
        cfg = copy.deepcopy(gtm.DEFAULT_CONFIG)
        cfg['web'].update(password='test-only', secret='a' * 32)
        cfg['nodes'] = [dict(target=f'n{i}.example.com', name=f'N{i}', port=443, weight=1, enabled=i > 0) for i in range(3)]
        self.mock('config', new=gtm.validate_config(cfg))
        self.mock('state', new=gtm.new_state())
        self.mock('_config_revision', new=0)
        self.mock('app', new=copy.copy(gtm.app))
        gtm.app.config = gtm.app.config.copy()
        self.mock('log'); self.mock('save_config'); self.mock('save_state', return_value=True)
        self.refresh = self.mock('refresh_from_cf', return_value=True)
        self.switch = self.mock('switch_to', return_value=True)
        self.bad = set()
        self.probe = self.mock('_probe_one', side_effect=self.result)
        self.off, self.main, self.backup = [n['target'] for n in cfg['nodes']]
        gtm.state.update(current=self.main, cf_loaded=True, cf_stale=False)
        gtm.state['nodes'][self.off] = dict(last_probe_ts=time.time(), healthy=True)

    def result(self, n, cfg):
        return dict(healthy=n['target'] not in self.bad, ip='192.0.2.' + n['target'][1], api={}, tcp={})

    def test_skipped_disabled_node_single_a(self):
        gtm.config['cloudflare']['record_type'] = 'A'
        gtm.state['current'] = '192.0.2.1'
        self.assertTrue(gtm.probe_round())
        self.assertEqual(self.probe.call_count, 2)
        self.switch.assert_not_called()

    def test_disabled_probe_due(self):
        gtm.state['nodes'][self.off]['last_probe_ts'] -= 301
        self.assertTrue(gtm.probe_round())
        self.assertEqual(self.probe.call_count, 3)

    def test_fail_threshold(self):
        self.bad.add(self.main)
        self.assertTrue(gtm.probe_round()); self.switch.assert_not_called()
        self.assertTrue(gtm.probe_round()); self.assertEqual(self.switch.call_args.args[0], self.backup)

    def test_recovery_requires_consecutive_successes(self):
        gtm.state['current'] = self.backup
        gtm.config['probe']['recovery_success_threshold'] = 2
        for failed in [False, True, False]:
            self.bad = {self.main} if failed else set()
            self.assertTrue(gtm.probe_round()); self.switch.assert_not_called()
        self.assertTrue(gtm.probe_round()); self.assertEqual(self.switch.call_args.args[0], self.main)

    def test_disabled_current_uses_first_healthy(self):
        gtm.state['current'] = self.off
        self.assertTrue(gtm.probe_round()); self.assertEqual(self.switch.call_args.args[0], self.main)

    def test_failed_backup_only_primary_available(self):
        gtm.state['current'] = self.backup
        self.bad.add(self.backup)
        self.assertTrue(gtm.probe_round()); self.assertTrue(gtm.probe_round())
        self.assertEqual(self.switch.call_args.args[0], self.main)

    def test_no_healthy_candidate(self):
        self.bad.update([self.main, self.backup]); gtm.state['current'] = self.off
        self.assertTrue(gtm.probe_round()); self.switch.assert_not_called()

    def test_refresh_failure(self):
        self.refresh.return_value = False; gtm.state['current'] = self.off
        self.assertFalse(gtm.probe_round()); self.switch.assert_not_called()

    def test_paused_and_cooldown(self):
        gtm.state['current'] = self.off; gtm.config['auto_switch'] = False
        self.assertTrue(gtm.probe_round()); self.switch.assert_not_called()
        gtm.config.update(auto_switch=True, cooldown_minutes=1); gtm.state['last_switch_ts'] = time.time()
        self.assertTrue(gtm.probe_round()); self.switch.assert_not_called()

    def test_reenable_resets_streak(self):
        cached = gtm.state['nodes'][self.off]; cached.update(succ=21, fail=0)
        candidate = copy.deepcopy(gtm.config); candidate['nodes'][0]['enabled'] = True
        gtm.commit_config(candidate)
        self.assertEqual(cached['succ'], 0)
        self.assertTrue(gtm.probe_round()); self.switch.assert_not_called()

    def test_invalid_settings(self):
        for key, value in [('recovery_success_threshold', 101), ('disabled_probe_interval_seconds', 59)]:
            candidate = copy.deepcopy(gtm.config); candidate['probe'][key] = value
            with self.assertRaises(gtm.ValidationError):
                gtm.validate_config(candidate)

    def test_status(self):
        self.assertTrue(gtm.probe_round())
        with gtm.app.app_context():
            status = gtm.api_status().get_json()
        self.assertEqual(status['nodes'][1]['succ'], 1)
        self.assertEqual(status['nodes'][1]['verdict'], '正常')
        self.assertEqual(status['config']['recovery_success_threshold'], 20)
        self.assertLess(status['round_age'], 5)
