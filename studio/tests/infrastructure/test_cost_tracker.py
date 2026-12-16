"""Tests for the cost_tracker Lambda budget projection."""

import sys
from datetime import datetime, timezone
from unittest.mock import MagicMock, patch

from conftest import TERRAFORM_DIR

# Appended, not inserted, so the package's vendored pymysql does not shadow ours
sys.path.append(str(TERRAFORM_DIR / "cost_tracker_package"))

with patch.dict("os.environ", {"ENV_PREFIX": "test"}):
    import cost_tracker  # noqa: E402

INSTANCES = {"running_instances": 1}
USERS = {"free": 0, "premium": 0}
HOURS = {
    "premium_total_hours": 0,
    "premium_user_count": 0,
    "free_total_hours": 0,
    "free_user_count": 0,
}


def _published_names(actual_spend):
    calculated = cost_tracker.calculate_metrics(
        INSTANCES, INSTANCES, USERS, actual_spend, HOURS
    )
    cw = MagicMock()
    cost_tracker.publish_metrics(
        cw, INSTANCES, INSTANCES, USERS, actual_spend, calculated
    )
    data = cw.put_metric_data.call_args.kwargs["MetricData"]
    return {m["MetricName"]: m["Value"] for m in data}


def test_first_of_month_spend_is_unknown():
    first = datetime(2026, 12, 1, 5, tzinfo=timezone.utc)
    ce = MagicMock()
    with patch.object(cost_tracker, "datetime") as dt:
        dt.now.return_value = first
        assert cost_tracker.query_actual_spend(ce) is None
    ce.get_cost_and_usage.assert_not_called()


def test_cost_explorer_error_is_unknown():
    ce = MagicMock()
    ce.get_cost_and_usage.side_effect = RuntimeError("throttled")
    with patch.object(cost_tracker, "datetime") as dt:
        dt.now.return_value = datetime(2026, 12, 2, 5, tzinfo=timezone.utc)
        assert cost_tracker.query_actual_spend(ce) is None


def test_unknown_spend_publishes_no_budget_datapoint():
    published = _published_names(None)
    assert "ExpectedMonthlyBudget" not in published
    assert "ActualMonthToDateSpend" not in published
    assert "PremiumInstanceCount" in published


def test_known_spend_publishes_projection():
    published = _published_names(0.0)
    assert published["ExpectedMonthlyBudget"] == 0.0
    assert published["ActualMonthToDateSpend"] == 0.0
