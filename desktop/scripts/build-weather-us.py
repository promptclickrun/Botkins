"""Rebuild the offline US coverage and weather station index. No dependencies."""
import gzip
import io
import json
import pathlib
import struct
import urllib.request
import zipfile

STATIONS = 'https://aviationweather.gov/data/cache/stations.cache.json.gz'
BOUNDARY = 'https://www2.census.gov/geo/tiger/GENZ2024/shp/cb_2024_us_nation_5m.zip'


def download(url):
    request = urllib.request.Request(url, headers={'User-Agent': 'Botkins/1.0 (https://github.com/promptclickrun/Botkins)'})
    with urllib.request.urlopen(request, timeout=25) as response:
        return response.read()


def rings():
    # The national boundary contains one multipart Polygon. Split long rings
    # into readable lines; store integer thousandths of a degree, lon first.
    archive = zipfile.ZipFile(io.BytesIO(download(BOUNDARY)))
    data = archive.read('cb_2024_us_nation_5m.shp')
    kind, count, size = struct.unpack_from('<i32xii', data, 108)
    assert kind == 5 and 152 + count * 4 + size * 16 == len(data)
    starts = [*struct.unpack_from(f'<{count}i', data, 152), size]
    points = list(struct.iter_unpack('<dd', data[152 + count * 4:]))
    for start, end in zip(starts, starts[1:]):
        ring = [f'{round(x*1000)},{round(y*1000)}' for x, y in points[start:end]]
        yield [' '.join(ring[i:i+32]) for i in range(0, len(ring), 32)]


def valid_point(row):
    # NOAA includes placeholder coordinates. Check raw values before rounding.
    lat, lon = row.get('lat'), row.get('lon')
    return (type(lat) in (int, float) and -90 <= lat <= 90 and
            type(lon) in (int, float) and -180 <= lon <= 180)


rows = json.loads(gzip.decompress(download(STATIONS)))
stations = sorted({f"{row['lat']:.3f},{row['lon']:.3f}" for row in rows
                   if row.get('country') in ('US', 'PR', 'VI', 'GU', 'MP', 'AS')
                   and 'METAR' in (row.get('siteType') or []) and valid_point(row)})
assert len(stations) >= 1500
output = pathlib.Path(__file__).resolve().parents[1] / 'src/shared/inboxUsStations.json'
output.write_text(json.dumps(dict(source=STATIONS, boundary=BOUNDARY, generator='desktop/scripts/build-weather-us.py',
                                  us=stations, rings=list(rings())), indent=2) + '\n')
# The Electron host ships independently from the renderer. It needs only the public allowlist.
allowlist = pathlib.Path(__file__).resolve().parents[1] / 'desktop/weather-sites.json'
allowlist.write_text(json.dumps(stations, indent=2) + '\n')
