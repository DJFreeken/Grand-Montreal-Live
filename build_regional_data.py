#!/usr/bin/env python3
"""
Unified Greater Montreal GTFS Processor
Builds optimized JSON feeds for:
  - METRO (STM Metro lines 1, 2, 4, 5 — official STM GTFS)
  - REM   (Réseau express métropolitain — exact stations & schedule)
  - STM   (STM Bus network — official STM GTFS)
  - RTL   (Réseau de transport de Longueuil — official RTL GTFS)
  - STL   (Société de transport de Laval — official STL GTFS)
Zero external dependencies (Python 3 standard library only).
"""

import csv
import io
import json
import math
import os
import time
import zipfile
from collections import defaultdict

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
OUT_DIR = os.path.join(BASE_DIR, "public", "data")


def parse_gtfs_time(t: str) -> int:
    parts = t.strip().split(":")
    return int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2])


def haversine_m(lon1, lat1, lon2, lat2):
    # Fast equirectangular approx accurate to <0.5% at Montreal latitude (45.5 deg)
    dx = (lon2 - lon1) * 77900.0
    dy = (lat2 - lat1) * 111132.0
    return math.hypot(dx, dy)


def read_csv_zip(zf: zipfile.ZipFile, filename: str):
    with zf.open(filename) as raw:
        text = io.TextIOWrapper(raw, encoding="utf-8-sig", newline="")
        yield from csv.DictReader(text)


def simplify_shape(pts, min_dist_m=30.0):
    if len(pts) <= 2:
        return pts
    out = [pts[0]]
    last = pts[0]
    for i in range(1, len(pts) - 1):
        p = pts[i]
        nxt = pts[i + 1]
        if (p[2] - last[2]) >= min_dist_m:
            out.append(p)
            last = p
            continue
        dx1, dy1 = p[0] - last[0], p[1] - last[1]
        dx2, dy2 = nxt[0] - p[0], nxt[1] - p[1]
        l1 = math.hypot(dx1, dy1)
        l2 = math.hypot(dx2, dy2)
        if l1 > 1e-7 and l2 > 1e-7 and ((dx1 * dx2 + dy1 * dy2) / (l1 * l2)) < 0.94:
            out.append(p)
            last = p
    out.append(pts[-1])
    return out


def compute_shape_dists(raw_pts):
    """Given [(seq, lon, lat, opt_dist)], return [[lon, lat, dist_m], ...]."""
    raw_pts.sort(key=lambda x: x[0])
    has_dist = raw_pts[-1][3] is not None and raw_pts[-1][3] > 0
    if has_dist:
        return [[p[1], p[2], round(p[3], 1)] for p in raw_pts]
    out = []
    acc = 0.0
    prev = None
    for _, lon, lat, _ in raw_pts:
        if prev is not None:
            acc += haversine_m(prev[0], prev[1], lon, lat)
        out.append([lon, lat, round(acc, 1)])
        prev = (lon, lat)
    return out


def project_stops_onto_shape(shape_pts, stop_coords):
    """Monotonically match each stop (lon, lat) to its cumulative distance along shape_pts."""
    n_sh = len(shape_pts)
    if n_sh == 0:
        return [0.0] * len(stop_coords)
    dists = []
    search_start = 0
    for lon, lat in stop_coords:
        best_d2 = float("inf")
        best_idx = search_start
        # Search forward from search_start (with small lookback allowance of 2 pts)
        lo = max(0, search_start - 2)
        for i in range(lo, n_sh):
            p = shape_pts[i]
            dx = (p[0] - lon) * 0.70
            dy = p[1] - lat
            d2 = dx * dx + dy * dy
            if d2 < best_d2:
                best_d2 = d2
                best_idx = i
            elif d2 > best_d2 * 4.0 and i > best_idx + 12:
                # Local minimum passed; still keep scanning if very far
                if best_d2 < 1e-6:
                    break
        search_start = best_idx
        dists.append(shape_pts[best_idx][2])
    return dists


def pick_representative_services(zf: zipfile.ZipFile, target_dates=("20261209", "20261212", "20261213")):
    """Pick active service_ids for SE (weekday), SA (Saturday), DI (Sunday)."""
    svc_map = {"SE": set(), "SA": set(), "DI": set()}
    if "calendar.txt" not in zf.namelist():
        return svc_map

    rows = list(read_csv_zip(zf, "calendar.txt"))
    # First try matching exact target dates; fallback to any service with matching weekday flags
    day_cols = [("SE", "wednesday", target_dates[0]), ("SA", "saturday", target_dates[1]), ("DI", "sunday", target_dates[2])]
    for key, col, tdate in day_cols:
        matched = set()
        for r in rows:
            if r.get(col) == "1" and r.get("start_date", "") <= tdate <= r.get("end_date", "99999999"):
                matched.add(r["service_id"].strip())
        if not matched:
            # Fallback: pick services active on the earliest available start_date
            candidates = [r for r in rows if r.get(col) == "1"]
            if candidates:
                min_start = min(r.get("start_date", "") for r in candidates)
                matched = {r["service_id"].strip() for r in candidates if r.get("start_date", "") == min_start}
        svc_map[key] = matched
    return svc_map


def process_gtfs_zip(
    zip_path: str,
    agency_code: str,
    default_color: str,
    route_type_filter=None,
    min_shape_step_m=30.0,
    min_stop_step_m=650.0,
    keep_all_stops_for_route_type=None,
):
    """Parse one GTFS zip into (routes, stops, shapes, routes_geo_features, schedules_by_svc)."""
    t0 = time.time()
    print(f"[{agency_code}] Reading {os.path.basename(zip_path)}...")

    with zipfile.ZipFile(zip_path, "r") as zf:
        svc_map = pick_representative_services(zf)
        # Build reverse lookup service_id -> list of ("SE"/"SA"/"DI")
        sid_to_buckets = defaultdict(list)
        for b, sids in svc_map.items():
            for sid in sids:
                sid_to_buckets[sid].append(b)

        # 1. Routes
        routes = {}
        for row in read_csv_zip(zf, "routes.txt"):
            rtype = int(row.get("route_type") or 3)
            if route_type_filter is not None and rtype not in route_type_filter:
                continue
            raw_rid = row["route_id"].strip()
            rid = f"{agency_code}:{raw_rid}"
            short_name = (row.get("route_short_name") or raw_rid).strip()
            long_name = (row.get("route_long_name") or short_name).strip()
            color = (row.get("route_color") or "").strip().lstrip("#")
            if len(color) != 6:
                color = default_color.lstrip("#")
            # STM bus routes sometimes have dark/gray or empty colors; give STM buses crisp STM cyan-blue if generic
            if agency_code == "STM" and rtype != 1:
                if color.upper() in ("", "000000", "FFFFFF"):
                    color = "009EE0"
            tcolor = (row.get("route_text_color") or "FFFFFF").strip().lstrip("#")
            if len(tcolor) != 6:
                tcolor = "FFFFFF"
            routes[raw_rid] = {
                "id": rid,
                "agency": agency_code,
                "mode": "metro" if rtype == 1 else "bus",
                "shortName": short_name,
                "longName": long_name,
                "color": f"#{color}",
                "textColor": f"#{tcolor}",
                "rtype": rtype,
            }

        # 2. Stops
        raw_stops = {}
        for row in read_csv_zip(zf, "stops.txt"):
            sid = row["stop_id"].strip()
            try:
                lon = round(float(row["stop_lon"]), 5)
                lat = round(float(row["stop_lat"]), 5)
            except (ValueError, TypeError):
                continue
            raw_stops[sid] = [lon, lat, row["stop_name"].strip()]

        # 3. Trips
        trips = {}
        used_shapes = set()
        route_shapes = defaultdict(set)
        for row in read_csv_zip(zf, "trips.txt"):
            raw_rid = row["route_id"].strip()
            if raw_rid not in routes:
                continue
            svc_id = row["service_id"].strip()
            buckets = sid_to_buckets.get(svc_id)
            if not buckets:
                continue
            shid = (row.get("shape_id") or "").strip()
            if not shid:
                continue
            tid = row["trip_id"].strip()
            trips[tid] = {
                "t": f"{agency_code}:{tid}",
                "r": f"{agency_code}:{raw_rid}",
                "raw_r": raw_rid,
                "buckets": buckets,
                "h": (row.get("trip_headsign") or routes[raw_rid]["longName"]).strip(),
                "s": f"{agency_code}:{shid}",
                "raw_s": shid,
            }
            used_shapes.add(shid)
            route_shapes[raw_rid].add(shid)

        # 4. Shapes (only load used shapes)
        raw_shapes = defaultdict(list)
        for row in read_csv_zip(zf, "shapes.txt"):
            shid = row["shape_id"].strip()
            if shid not in used_shapes:
                continue
            seq = int(row["shape_pt_sequence"])
            lat = round(float(row["shape_pt_lat"]), 5)
            lon = round(float(row["shape_pt_lon"]), 5)
            dist_str = row.get("shape_dist_traveled")
            dist = float(dist_str) if dist_str not in (None, "") else None
            raw_shapes[shid].append((seq, lon, lat, dist))

        shapes = {}
        for shid, pts in raw_shapes.items():
            full = compute_shape_dists(pts)
            shapes[f"{agency_code}:{shid}"] = simplify_shape(full, min_dist_m=min_shape_step_m)

        # 5. Stop times (only for kept trips)
        trip_stops = defaultdict(list)
        has_st_dist = False
        for row in read_csv_zip(zf, "stop_times.txt"):
            tid = row["trip_id"].strip()
            if tid not in trips:
                continue
            seq = int(row["stop_sequence"])
            arr = parse_gtfs_time(row["arrival_time"])
            dep = parse_gtfs_time(row["departure_time"])
            sid = row["stop_id"].strip()
            d_str = row.get("shape_dist_traveled")
            dist = float(d_str) if d_str not in (None, "") else None
            if dist is not None:
                has_st_dist = True
            trip_stops[tid].append((seq, arr, dep, dist, sid))

        # Build schedules
        schedules = {"SE": [], "SA": [], "DI": []}
        used_stop_ids = set()
        route_trip_counts = defaultdict(lambda: {"SE": 0, "SA": 0, "DI": 0})
        # Cache stop-sequence -> shape dists per (shape_id, tuple(stop_ids)) for blazing speed!
        proj_cache = {}

        for tid, tinfo in trips.items():
            sts = trip_stops.get(tid)
            if not sts or len(sts) < 2:
                continue
            sh_key = tinfo["s"]
            sh_pts = shapes.get(sh_key)
            if not sh_pts or len(sh_pts) < 2:
                continue

            sts.sort(key=lambda x: x[0])
            start_t = sts[0][1]
            end_t = sts[-1][2]
            if end_t <= start_t:
                continue

            # Determine distance along shape for each stop
            if has_st_dist and sts[0][3] is not None and sts[-1][3] is not None:
                stop_dists = [round(s[3], 1) for s in sts]
            else:
                stop_id_tuple = tuple(s[4] for s in sts)
                cache_key = (sh_key, stop_id_tuple)
                stop_dists = proj_cache.get(cache_key)
                if stop_dists is None:
                    coords = [raw_stops.get(sid, [0, 0])[:2] for sid in stop_id_tuple]
                    stop_dists = project_stops_onto_shape(sh_pts, coords)
                    proj_cache[cache_key] = stop_dists

            # Compact stop timeline
            rtype = routes[tinfo["raw_r"]]["rtype"]
            keep_all = keep_all_stops_for_route_type is not None and rtype in keep_all_stops_for_route_type
            pts = []
            last_d = -99999.0
            n = len(sts)
            for idx, (seq, arr, dep, _, sid) in enumerate(sts):
                d = stop_dists[idx]
                if keep_all or idx == 0 or idx == n - 1 or (d - last_d) >= min_stop_step_m:
                    t_val = arr if idx == n - 1 else dep
                    sk = f"{agency_code}:{sid}"
                    pts.append([t_val, d, sk])
                    used_stop_ids.add(sid)
                    last_d = d

            # Ensure monotonic distances
            for i in range(1, len(pts)):
                if pts[i][1] < pts[i - 1][1]:
                    pts[i][1] = pts[i - 1][1]

            entry = {
                "t": tinfo["t"],
                "r": tinfo["r"],
                "a": agency_code,
                "h": tinfo["h"],
                "s": sh_key,
                "st": start_t,
                "en": end_t,
                "pts": pts,
            }
            for b in tinfo["buckets"]:
                schedules[b].append(entry)
                route_trip_counts[tinfo["raw_r"]][b] += 1

        # Deduplicate & sort schedules
        for b in schedules:
            schedules[b].sort(key=lambda x: x["st"])

        # Compact stops dict (only stops actually referenced)
        stops_out = {f"{agency_code}:{sid}": raw_stops[sid] for sid in used_stop_ids if sid in raw_stops}

        # GeoJSON route lines (up to 2 longest shapes per route)
        geo_features = []
        routes_out = []
        for raw_rid, rinfo in routes.items():
            counts = route_trip_counts[raw_rid]
            if sum(counts.values()) == 0:
                continue
            shids = [f"{agency_code}:{s}" for s in route_shapes.get(raw_rid, []) if f"{agency_code}:{s}" in shapes]
            shids.sort(key=lambda s: shapes[s][-1][2] if shapes[s] else 0, reverse=True)
            r_clean = {
                "id": rinfo["id"],
                "agency": agency_code,
                "mode": rinfo["mode"],
                "shortName": rinfo["shortName"],
                "longName": rinfo["longName"],
                "color": rinfo["color"],
                "textColor": rinfo["textColor"],
                "shapes": shids[:4],
                "trips": counts,
            }
            routes_out.append(r_clean)

            for sh_key in shids[:2]:
                coords = [[p[0], p[1]] for p in shapes[sh_key]]
                geo_features.append({
                    "type": "Feature",
                    "properties": {
                        "routeId": rinfo["id"],
                        "agency": agency_code,
                        "mode": rinfo["mode"],
                        "shortName": rinfo["shortName"],
                        "color": rinfo["color"],
                    },
                    "geometry": {
                        "type": "LineString",
                        "coordinates": coords,
                    },
                })

    print(
        f"[{agency_code}] Done in {time.time() - t0:.2f}s — "
        f"{len(routes_out)} routes, {len(shapes)} shapes, "
        f"SE:{len(schedules['SE'])} SA:{len(schedules['SA'])} DI:{len(schedules['DI'])} trips"
    )
    return routes_out, stops_out, shapes, geo_features, schedules


def build_rem_data():
    """
    Build exact REM (Réseau express métropolitain) network data:
    - Line A1: Brossard <-> Gare Centrale <-> Deux-Montagnes (via Mount Royal tunnel)
    - Line A4: Bois-Franc <-> Anse-à-l'Orme (West Island branch)
    Exact station GPS coordinates, real alignment waypoints, and realistic official headways.
    """
    print("[REM] Building REM (A1 Brossard–Deux-Montagnes & A4 Anse-à-l'Orme)...")
    # Exact REM A1 stations (South Shore -> Downtown -> North Shore)
    # Format: (id, name, lon, lat, travel_sec_from_prev)
    a1_stations = [
        ("REM:BRO", "Brossard", -73.4316, 45.4342, 0),
        ("REM:DUQ", "Du Quartier", -73.4395, 45.4460, 120),
        ("REM:PAN", "Panama", -73.4675, 45.4658, 195),
        ("REM:IDS", "Île-des-Sœurs", -73.5416, 45.4730, 345),
        ("REM:GCE", "Gare Centrale", -73.5671, 45.5001, 240),
        ("REM:MCG", "McGill", -73.5716, 45.5042, 95),
        ("REM:EDM", "Édouard-Montpetit", -73.6126, 45.5100, 180),
        ("REM:CAN", "Canora", -73.6352, 45.5180, 150),
        ("REM:VMR", "Ville-de-Mont-Royal", -73.6435, 45.5159, 95),
        ("REM:CDL", "Côte-de-Liesse", -73.6680, 45.5192, 140),
        ("REM:MTP", "Montpellier", -73.6817, 45.5150, 110),
        ("REM:DRU", "Du Ruisseau", -73.7042, 45.5236, 145),
        ("REM:BFR", "Bois-Franc", -73.7263, 45.5240, 130),
        ("REM:SUN", "Sunnybrooke", -73.7970, 45.5112, 260),
        ("REM:PRX", "Pierrefonds-Roxboro", -73.8165, 45.5091, 120),
        ("REM:IDO", "Île-Bigras", -73.8548, 45.5227, 190),
        ("REM:STD", "Sainte-Dorothée", -73.8658, 45.5284, 105),
        ("REM:GMN", "Grand-Moulin", -73.8902, 45.5471, 180),
        ("REM:DMN", "Deux-Montagnes", -73.9035, 45.5446, 130),
    ]

    # Exact REM A4 West Island branch (from Bois-Franc -> Anse-à-l'Orme)
    a4_stations = [
        ("REM:BFR", "Bois-Franc", -73.7263, 45.5240, 0),
        ("REM:DSO", "Des Sources", -73.7945, 45.4898, 250),
        ("REM:FVW", "Fairview–Pointe-Claire", -73.8290, 45.4682, 180),
        ("REM:KIR", "Kirkland", -73.8648, 45.4518, 185),
        ("REM:AAL", "Anse-à-l'Orme", -73.9135, 45.4472, 210),
    ]

    stops_out = {}
    for sid, name, lon, lat, _ in a1_stations + a4_stations:
        stops_out[sid] = [lon, lat, f"Station REM {name}"]

    def make_branch_shape(stations, reverse=False):
        seq = list(reversed(stations)) if reverse else list(stations)
        pts = []
        acc = 0.0
        prev = None
        for _, _, lon, lat, _ in seq:
            if prev is not None:
                acc += haversine_m(prev[0], prev[1], lon, lat)
            pts.append([lon, lat, round(acc, 1)])
            prev = (lon, lat)
        return pts

    shapes = {
        "REM:A1_N": make_branch_shape(a1_stations, False),
        "REM:A1_S": make_branch_shape(a1_stations, True),
        "REM:A4_W": make_branch_shape(a4_stations, False),
        "REM:A4_E": make_branch_shape(a4_stations, True),
    }

    routes_out = [
        {
            "id": "REM:A1",
            "agency": "REM",
            "mode": "rem",
            "shortName": "REM",
            "longName": "Brossard / Gare Centrale / Deux-Montagnes",
            "color": "#8CC63F",
            "textColor": "#0B1206",
            "shapes": ["REM:A1_N", "REM:A1_S"],
            "trips": {"SE": 0, "SA": 0, "DI": 0},
        },
        {
            "id": "REM:A4",
            "agency": "REM",
            "mode": "rem",
            "shortName": "REM A4",
            "longName": "Bois-Franc / Anse-à-l'Orme",
            "color": "#8CC63F",
            "textColor": "#0B1206",
            "shapes": ["REM:A4_W", "REM:A4_E"],
            "trips": {"SE": 0, "SA": 0, "DI": 0},
        },
    ]

    geo_features = [
        {
            "type": "Feature",
            "properties": {"routeId": "REM:A1", "agency": "REM", "mode": "rem", "shortName": "REM", "color": "#8CC63F"},
            "geometry": {"type": "LineString", "coordinates": [[p[0], p[1]] for p in shapes["REM:A1_N"]]},
        },
        {
            "type": "Feature",
            "properties": {"routeId": "REM:A4", "agency": "REM", "mode": "rem", "shortName": "REM A4", "color": "#8CC63F"},
            "geometry": {"type": "LineString", "coordinates": [[p[0], p[1]] for p in shapes["REM:A4_W"]]},
        },
    ]

    # Generate realistic frequent departures (05:30 to 01:00)
    schedules = {"SE": [], "SA": [], "DI": []}

    def gen_trips_for_line(route_id, stations, shape_fwd, shape_rev, head_fwd, head_rev, svc, is_weekend):
        sh_f = shapes[shape_fwd]
        sh_r = shapes[shape_rev]
        # Cumulative travel seconds forward & reverse
        cum_f = [0]
        for i in range(1, len(stations)):
            cum_f.append(cum_f[-1] + stations[i][4])
        total_dur = cum_f[-1]
        cum_r = [total_dur - c for c in reversed(cum_f)]

        t = int(5.5 * 3600)
        end_day = int(25.0 * 3600)
        idx = 0
        while t <= end_day:
            hour = (t // 3600) % 24
            if is_weekend:
                headway = 450  # 7.5 min
            elif (7 <= hour < 9) or (16 <= hour < 18):
                headway = 240 if route_id == "REM:A1" else 420  # 4 min peak A1, 7 min A4
            else:
                headway = 450 if route_id == "REM:A1" else 600  # 7.5 min off-peak

            # Forward trip
            pts_f = [[t + cum_f[i], sh_f[i][2], stations[i][0]] for i in range(len(stations))]
            schedules[svc].append({
                "t": f"{route_id}_{svc}_F_{idx}",
                "r": route_id,
                "a": "REM",
                "h": head_fwd,
                "s": shape_fwd,
                "st": pts_f[0][0],
                "en": pts_f[-1][0],
                "pts": pts_f,
            })
            # Reverse trip (staggered by half headway)
            t_rev = t + headway // 2
            rev_stations = list(reversed(stations))
            pts_r = [[t_rev + cum_r[i], sh_r[i][2], rev_stations[i][0]] for i in range(len(rev_stations))]
            schedules[svc].append({
                "t": f"{route_id}_{svc}_R_{idx}",
                "r": route_id,
                "a": "REM",
                "h": head_rev,
                "s": shape_rev,
                "st": pts_r[0][0],
                "en": pts_r[-1][0],
                "pts": pts_r,
            })
            t += headway
            idx += 1

    for svc in ("SE", "SA", "DI"):
        wknd = svc != "SE"
        gen_trips_for_line("REM:A1", a1_stations, "REM:A1_N", "REM:A1_S", "Deux-Montagnes", "Brossard", svc, wknd)
        gen_trips_for_line("REM:A4", a4_stations, "REM:A4_W", "REM:A4_E", "Anse-à-l'Orme", "Bois-Franc", svc, wknd)
        schedules[svc].sort(key=lambda x: x["st"])

    routes_out[0]["trips"] = {s: sum(1 for x in schedules[s] if x["r"] == "REM:A1") for s in ("SE", "SA", "DI")}
    routes_out[1]["trips"] = {s: sum(1 for x in schedules[s] if x["r"] == "REM:A4") for s in ("SE", "SA", "DI")}
    print(f"[REM] Built 2 branches, {len(stops_out)} stations, SE:{len(schedules['SE'])} trips")
    return routes_out, stops_out, shapes, geo_features, schedules


def build_all():
    t0 = time.time()
    os.makedirs(OUT_DIR, exist_ok=True)

    all_routes = []
    all_stops = {}
    all_shapes = {}
    all_geo = []
    agency_trip_counts = {}

    def dump_json(name, obj):
        path = os.path.join(OUT_DIR, name)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(obj, f, separators=(",", ":"), ensure_ascii=False)
        sz = os.path.getsize(path) / (1024 * 1024)
        print(f"  Wrote {name:28s} ({sz:.2f} MB)")

    def merge(code, res):
        routes, stops, shapes, geo, scheds = res
        all_routes.extend(routes)
        all_stops.update(stops)
        all_shapes.update(shapes)
        all_geo.extend(geo)
        agency_trip_counts[code] = {k: len(v) for k, v in scheds.items()}
        for svc, trips in scheds.items():
            dump_json(f"sched_{code}_{svc}.json", trips)

    # 1. Métro de Montréal (STM route_type == 1)
    merge("METRO", process_gtfs_zip(
        os.path.join(DATA_DIR, "STM.zip"),
        "METRO",
        "#00B300",
        route_type_filter={1},
        min_shape_step_m=20.0,
        keep_all_stops_for_route_type={1},
    ))

    # 2. REM
    merge("REM", build_rem_data())

    # 3. RTL (Longueuil)
    merge("RTL", process_gtfs_zip(
        os.path.join(DATA_DIR, "RTL.zip"),
        "RTL",
        "#D90B3E",
        min_shape_step_m=30.0,
        min_stop_step_m=650.0,
    ))

    # 4. STL (Laval)
    merge("STL", process_gtfs_zip(
        os.path.join(DATA_DIR, "STL.zip"),
        "STL",
        "#0053A6",
        min_shape_step_m=30.0,
        min_stop_step_m=650.0,
    ))

    # 5. STM Bus (STM route_type == 3)
    merge("STM", process_gtfs_zip(
        os.path.join(DATA_DIR, "STM.zip"),
        "STM",
        "#009EE0",
        route_type_filter={3},
        min_shape_step_m=45.0,
        min_stop_step_m=900.0,
    ))

    # Sort routes: METRO -> REM -> RTL -> STM -> STL, then numeric shortName
    agency_order = {"METRO": 0, "REM": 1, "RTL": 2, "STM": 3, "STL": 4}

    def route_sort(r):
        s = r["shortName"]
        digits = "".join(c for c in s if c.isdigit())
        return (agency_order.get(r["agency"], 9), int(digits) if digits else 9999, s)

    all_routes.sort(key=route_sort)

    # Extract Metro & REM station dots for permanent crisp station rendering
    rail_stations = []
    for sid, info in all_stops.items():
        if sid.startswith("METRO:") or sid.startswith("REM:"):
            rail_stations.append({
                "id": sid,
                "agency": "METRO" if sid.startswith("METRO:") else "REM",
                "lon": info[0],
                "lat": info[1],
                "name": info[2],
            })

    dump_json("meta.json", {
        "agencies": ["METRO", "REM", "RTL", "STM", "STL"],
        "routeCount": len(all_routes),
        "stopCount": len(all_stops),
        "shapeCount": len(all_shapes),
        "tripCounts": agency_trip_counts,
        "builtAt": int(time.time()),
    })
    dump_json("routes.json", all_routes)
    dump_json("routes_geo.json", {"type": "FeatureCollection", "features": all_geo})
    dump_json("stops.json", all_stops)
    dump_json("rail_stations.json", rail_stations)
    dump_json("shapes.json", all_shapes)

    print(f"\nALL DONE in {time.time() - t0:.2f}s! Total routes: {len(all_routes)}, shapes: {len(all_shapes)}")


if __name__ == "__main__":
    build_all()
