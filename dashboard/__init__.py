"""
Loki Mode dashboard library modules, imported by the CLI (autonomy/loki).

There is no server here: the dashboard and its API are the Control Plane
(packages/control-plane, `loki dashboard`). The classic FastAPI server was removed (#677).

Modules:
    registry: the ~/.loki/dashboard/projects.json project registry
    api_releases: release reader (loki proof releases)
    migration_engine: loki migrate
    rigour_integration: loki audit scan
    audit: verify_log_integrity for audit logs written by older installs
"""

__version__ = "13.12.1"

__all__ = ["__version__"]
