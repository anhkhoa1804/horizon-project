-- 037: Allow SENSOR_RECOVERED events in environmental_events.
--
-- Supports reliable soil sensor state transitions (Healthy -> Fault -> Healthy)
-- without displaying recoveries as fault alarms.
--
-- STATUS: written for review. NOT applied to any database by Phase 3D.

alter table public.environmental_events
  drop constraint if exists environmental_events_event_type_check;

alter table public.environmental_events
  add constraint environmental_events_event_type_check
  check (event_type in (
    'HIGH_SALINITY',
    'SENSOR_FAULT',
    'SENSOR_RECOVERED',
    'LOW_BATTERY',
    'OFFLINE'
  ));
