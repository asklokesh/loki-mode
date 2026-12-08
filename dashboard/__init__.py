"""
Loki Mode dashboard library modules, imported by the CLI (autonomy/loki, autonomy/run.sh).

There is no server here: the dashboard and its API are the Control Plane
(packages/control-plane, `loki dashboard`). The classic FastAPI server was removed (#677).

Modules:
    registry: the ~/.loki/dashboard/projects.json project registry
    api_runs, api_phases, api_releases: run, phase and release readers (loki run/phases/releases)
    migration_engine: loki migrate
    prompt_optimizer, failure_extractor: loki optimize
    rigour_integration: loki audit scan
    audit: verify_log_integrity for audit logs written by older installs
"""

__version__ = "11.204.0"

__all__ = ["__version__"]
