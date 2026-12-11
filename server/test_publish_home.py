import json,pathlib,sys,tempfile,unittest
from unittest.mock import patch
server=pathlib.Path(__file__).resolve().parent
sys.path.insert(0,str(server))
import publish_home as publisher
class RestartHistoryTest(unittest.TestCase):
    def test_interrupted_save_keeps_previous_usage_after_restart(self):
        with tempfile.TemporaryDirectory() as folder:
            history=pathlib.Path(folder)/'limits-history.json'
            old=[{'t':'2026-11-17T12:00:00+00:00','claudeWeekUsed':{'fixture':20}}, {'t':'2026-11-18T12:00:00+00:00','claudeWeekUsed':{'fixture':30}}]
            history.write_text(json.dumps(old),encoding='utf-8')
            real_write=pathlib.Path.write_text
            def interrupted_write(path,data,*args,**kwargs):
                if path==history:
                    with path.open('w',encoding='utf-8') as stream:
                        stream.write('[')
                    raise OSError('simulated shutdown during history write')
                return real_write(path,data,*args,**kwargs)
            real_replace=publisher.os.replace
            def interrupted_replace(src,dst):
                if pathlib.Path(dst)==history:
                    raise OSError('simulated shutdown before history replacement')
                return real_replace(src,dst)
            with patch.object(publisher,'HISTORY',history):
                with patch.object(pathlib.Path,'write_text',interrupted_write),patch.object(publisher.os,'replace',interrupted_replace):
                    with self.assertRaises(OSError):
                        publisher.update_history([], '2026-11-18T13:00:00+00:00')
                # A new invocation after the restart must still return prior dates.
                restored=publisher.update_history([], '2026-11-19T13:00:00+00:00')
            self.assertTrue(all(row in restored for row in old), 'previous usage vanished after interrupted save and restart')

    def test_normal_restart_retains_prior_samples_and_new_weekly_usage(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(publisher,'HISTORY',pathlib.Path(folder)/'limits-history.json'):
            account={'id':'fixture','plan':'Claude Max','windows':[{'durationMins':10080,'usedPercent':20}]}
            publisher.update_history([account], '2026-11-17T12:00:00+00:00')
            account['windows'][0]['usedPercent']=30
            # Independent invocation reloads persisted state, with no in-memory cache.
            rows=publisher.update_history([account], '2026-11-18T12:00:00+00:00')
            self.assertEqual([point[1:] for point in publisher.claude_series(rows,[account])],[[400,500],[350,500]])
            self.assertEqual(json.loads(publisher.HISTORY.read_text()),json.loads(publisher.HISTORY.with_suffix('.json.bak').read_text()))

    def test_corrupt_or_missing_archive_recovers_from_backup(self):
        for damage in ('[', '{"wrong":"shape"}', 'missing'):
            with self.subTest(damage=damage), tempfile.TemporaryDirectory() as folder, patch.object(publisher,'HISTORY',pathlib.Path(folder)/'limits-history.json'):
                old=[{'t':'2026-11-17T12:00:00+00:00','claudeWeekUsed':{'fixture':20}}]
                publisher.HISTORY.with_suffix('.json.bak').write_text(json.dumps(old),encoding='utf-8')
                if damage!='missing':
                    publisher.HISTORY.write_text(damage,encoding='utf-8')
                rows=publisher.update_history([], '2026-11-19T13:00:00+00:00')
                self.assertIn(old[0],rows)
                self.assertIn(old[0],json.loads(publisher.HISTORY.read_text()))

    def test_unrecoverable_archive_is_preserved(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(publisher,'HISTORY',pathlib.Path(folder)/'limits-history.json'):
            publisher.HISTORY.write_text('[',encoding='utf-8')
            with self.assertRaisesRegex(RuntimeError,'preserved'):
                publisher.update_history([], '2026-11-19T13:00:00+00:00')
            self.assertEqual(publisher.HISTORY.read_text(),'[')
            self.assertFalse(publisher.HISTORY.with_suffix('.json.bak').exists())

    def test_failed_backup_save_leaves_archive_and_backup_unchanged(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(publisher,'HISTORY',pathlib.Path(folder)/'limits-history.json'):
            publisher.update_history([], '2026-11-17T12:00:00+00:00')
            old=publisher.HISTORY.read_bytes()
            with patch.object(publisher.os,'replace',side_effect=OSError('interrupted backup replacement')):
                with self.assertRaises(OSError):
                    publisher.update_history([], '2026-11-19T13:00:00+00:00')
            self.assertEqual(publisher.HISTORY.read_bytes(),old)
            self.assertEqual(publisher.HISTORY.with_suffix('.json.bak').read_bytes(),old)
            self.assertEqual(list(pathlib.Path(folder).glob('*.tmp')),[])


class RecoveredHistoryTest(unittest.TestCase):
    def test_original_aggregate_keeps_historical_capacity_after_account_swap(self):
        history = [{"t": "2026-11-12T21:04:29+00:00", "claudePool": [273, 600]}]
        # Today the same instance id refers to Pro; the original aggregate
        # must retain the Max+Pro capacity it had when it was observed.
        accounts = [{"id": "claude_xello2", "plan": "Claude Pro"}]
        self.assertEqual(publisher.claude_series(history, accounts), [[1794517469, 273, 600]])

    def test_restored_records_survive_the_next_publisher_invocation(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(publisher, 'HISTORY', pathlib.Path(folder) / 'limits-history.json'):
            old = {"t": "2026-11-17T12:00:00+00:00", "claudePool": [500, 600],
                   "recovery": {"method": "rate-limit-events"}}
            publisher.HISTORY.write_text(json.dumps([old]), encoding='utf-8')
            rows = publisher.update_history([], '2026-11-19T13:00:00+00:00')
            self.assertIn(old, json.loads(publisher.HISTORY.read_text()))
            self.assertEqual(publisher.claude_series(rows, [])[0][1:], [500, 600])

    def test_invalid_recovered_aggregates_do_not_publish_false_points(self):
        for invalid in ([999, 600], [-1, 600], [1, 0], [True, 600], [1], [1, float('inf')]):
            with self.subTest(pool=invalid):
                self.assertEqual(publisher.claude_series([{"t": "2026-11-17T12:00:00+00:00", "claudePool": invalid}], []), [])

if __name__=='__main__':
    unittest.main()
