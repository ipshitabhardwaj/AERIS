import math
from simulation.config.settings import settings


class Drone:
    """Authoritative drone state container used by the simulation engine."""

    def __init__(self, drone_id: str, battery: float = 100.0, status: str = "idle", coordinates=(0, 5, 0)):
        self.id = drone_id
        self.battery_remaining = float(battery)
        self.status = status
        self.coordinates = tuple(float(v) for v in coordinates)
        self.base_coordinates = (settings.base_x, settings.base_y, settings.base_z)
        self.target_sector = None
        self.current_reason = None
        self.nav = None
        self.scanning_pending = False
        self.force_recall_requested = False

        # Operational & telemetry extensions
        self.heading_rad: float = 0.0
        self.distance_travelled: float = 0.0
        self.energy_consumed: float = 0.0
        self.survivors_located: int = 0
        self.completed_scans: int = 0
        self.scan_started_at: float | None = None
        self.scan_elapsed: float = 0.0
        self.scan_duration: float = settings.thermal_scan_duration
        self.scan_sector_id: str | None = None
        self.failure_reason: str | None = None
        self.target_lock_until: float = 0.0

    @property
    def display_id(self) -> str:
        if self.id.startswith("drone_"):
            suffix = self.id.split("_", 1)[1]
            if suffix.isdigit():
                return f"D-{int(suffix):02d}"
        return self.id.upper()

    def move_to(self, x: float, y: float, z: float):
        ox, oy, oz = self.coordinates
        dx, dz = float(x) - ox, float(z) - oz
        dist = math.hypot(dx, dz)
        if dist > 1e-4:
            self.heading_rad = math.atan2(dx, dz)
        self.distance_travelled += math.sqrt((float(x) - ox) ** 2 + (float(y) - oy) ** 2 + (float(z) - oz) ** 2)
        self.coordinates = (float(x), float(y), float(z))

    def drain_battery(self, amount: float):
        """Reduce battery by amount, clamped to [0, 100]."""
        try:
            amt = max(0.0, float(amount))
        except Exception:
            amt = 0.0
        before = self.battery_remaining
        self.battery_remaining = max(0.0, self.battery_remaining - amt)
        self.energy_consumed += max(0.0, before - self.battery_remaining)
        if self.battery_remaining <= 0.0:
            self.status = "offline"
            if not self.failure_reason:
                self.failure_reason = "battery_depleted"

    def charge(self, amount: float = 100.0):
        """Charge battery by amount (default to full top-up)."""
        try:
            amt = max(0.0, float(amount))
        except Exception:
            amt = 0.0
        self.battery_remaining = min(100.0, self.battery_remaining + amt)
        if self.battery_remaining > 0 and self.status == "offline" and self.failure_reason != "simulated_failure":
            self.status = "idle"
            self.failure_reason = None

    def set_status(self, status: str):
        import logging
        _logger = logging.getLogger("drone_status")
        old = self.status
        self.status = status
        if old != status:
            _logger.debug("%s status: %s -> %s (target=%s battery=%.1f)", self.id, old, status, self.target_sector, self.battery_remaining)

    def operational_status(self, target_hazard: str | None = None) -> str:
        if self.status == "offline":
            return "Offline"
        if self.status == "charging":
            return "Charging"
        if self.status == "scanning" or self.scanning_pending:
            return "Scanning"
        if self.target_sector == "__RECALL__":
            return "Returning to base"
        if self.status == "moving" or self.target_sector:
            if target_hazard in ("fire", "smoke"):
                return "Investigating"
            return "Searching"
        return "Ready"

    def current_task_label(self, target_hazard: str | None = None) -> str:
        if self.status == "offline":
            return "Offline (" + (self.failure_reason or "fault") + ")"
        if self.status == "charging":
            return f"Charging at base ({self.battery_remaining:.0f}%)"
        if self.status == "scanning" or self.scanning_pending:
            sec = self.scan_sector_id or self.target_sector or "sector"
            return f"Thermal scan · {sec}"
        if self.target_sector == "__RECALL__":
            return "Returning to base"
        if self.target_sector:
            hz = f" ({target_hazard})" if target_hazard in ("fire", "smoke") else ""
            return f"Transit to {self.target_sector}{hz}"
        return "Standby at base"

    def to_dict(self, target_hazard: str | None = None):
        scan_progress = 0.0
        if self.status == "scanning" and self.scan_duration > 0:
            scan_progress = min(1.0, max(0.0, self.scan_elapsed / self.scan_duration))
        return {
            "id": self.id,
            "display_id": self.display_id,
            "battery": round(self.battery_remaining, 1),
            "status": self.status,
            "operational_status": self.operational_status(target_hazard),
            "current_task": self.current_task_label(target_hazard),
            "coordinates": [round(c, 2) for c in self.coordinates],
            "base_coordinates": [round(c, 2) for c in self.base_coordinates],
            "target_sector": self.target_sector,
            "returning_to_base": self.target_sector == "__RECALL__",
            "reason": self.current_reason,
            "heading_rad": round(self.heading_rad, 3),
            "survivors_located": self.survivors_located,
            "completed_scans": self.completed_scans,
            "distance_travelled": round(self.distance_travelled, 1),
            "energy_consumed": round(self.energy_consumed, 1),
            "scan_progress": round(scan_progress, 2),
            "scan_sector_id": self.scan_sector_id,
            "failure_reason": self.failure_reason,
        }
