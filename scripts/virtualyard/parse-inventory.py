import argparse
import json
import re
from collections import Counter
from hashlib import sha256
from pathlib import Path
from urllib.parse import urlsplit

from bs4 import BeautifulSoup

SITE = 'BYD Nunawading'
STATUS = {'S': 'Sold', 'O': 'On Offer', 'I': 'In Stock', 'T': 'In Transit', 'NO': 'Not For Sale'}
BYD_MODELS = ('SEALION 7', 'SEALION 6', 'SEALION 8', 'ATTO 1', 'ATTO 2', 'ATTO 3', 'SHARK 6', 'DOLPHIN', 'SEAL')
KNOWN_MAKES = (
    'Alfa Romeo', 'Mercedes-Benz', 'Land Rover', 'Great Wall', 'BYD', 'Denza', 'Audi', 'BMW', 'Chery',
    'CUPRA', 'Ford', 'GWM', 'Haval', 'Holden', 'Honda', 'Hyundai', 'Isuzu', 'Jeep', 'Kia', 'LDV', 'Lexus',
    'Mazda', 'MG', 'MINI', 'Mitsubishi', 'Nissan', 'Peugeot', 'Polestar', 'Renault', 'Skoda', 'Subaru',
    'Suzuki', 'Tesla', 'Toyota', 'Volkswagen', 'Volvo',
)


def complete_rows(text):
    cursor = re.match(r'\s*\{\s*"data"\s*:\s*\[', text)
    if not cursor:
        raise ValueError('Unexpected shape for the truncated page')
    offset = cursor.end()
    decoder = json.JSONDecoder()
    rows = []
    while True:
        offset += len(re.match(r'[\s,]*', text[offset:])[0])
        if offset == len(text) or text[offset] == ']':
            return rows
        try:
            row, end = decoder.raw_decode(text, offset)
        except json.JSONDecodeError as error:
            if not rows or (error.msg != 'Unterminated string starting at' and error.pos < len(text) - 1):
                raise
            return rows
        rows.append(row)
        offset = end


def read_page(page, allow_incomplete):
    content = page.read_bytes()
    digest = sha256(content).hexdigest()
    text = content.decode('utf-8-sig')
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        if not allow_incomplete:
            raise
        return complete_rows(text), digest, None
    if not isinstance(data, dict):
        raise ValueError('Expected a Virtual Yard response object')
    total = data.get('recordsFiltered')
    if type(total) is not int or total < 1 or not isinstance(data.get('data'), list):
        raise ValueError('Expected Virtual Yard inventory rows and recordsFiltered')
    return data['data'], digest, total


def text(node):
    return node.get_text(' ', strip=True) if node else ''


def title_fields(title):
    match = re.fullmatch(r'(?:(\d{4})\s+)?(.*)', title)
    year, rest = match.groups()
    make = next((m for m in KNOWN_MAKES if rest.casefold().startswith(m.casefold() + ' ')), '')
    model = rest[len(make):].strip() if make else ''
    badge = ''
    if make == 'BYD':
        known = next((m for m in BYD_MODELS if model.upper() == m or model.upper().startswith(m + ' ')), '')
        if known:
            badge = model[len(known):].strip()
            model = known
    return {'year': int(year) if year else None, 'make': make, 'model': model, 'badge': badge}


def parse_vehicle(row):
    if len(row) != 7 or not all(isinstance(cell, str) for cell in row):
        raise ValueError('Unexpected Virtual Yard vehicle row format')
    stock = text(BeautifulSoup(row[0], 'html.parser').find('strong'))
    details = BeautifulSoup(row[2], 'html.parser')
    anchor = details.select_one('a.loadPage')
    links = [anchor.get('data-id', ''), anchor.get('href', '')] if anchor else []
    vehicle_id = next((m[1] for link in links if (m := re.search(r'(?:^|[?&])vehicleId=(\d+)(?:[&#]|$)', link))), '')
    if not stock or not vehicle_id:
        raise ValueError('Vehicle row lacks its stock or Virtual Yard ID')
    fields = {}
    for tr in details.select('table.card tr'):
        cells = tr.find_all('td', recursive=False)
        for label, value in zip(cells[::2], cells[1::2], strict=True):
            fields[text(label).rstrip(':')] = text(value)
    if fields.get('Yard') != SITE:
        raise ValueError('Inventory row has a different or missing yard')
    photo = BeautifulSoup(row[1], 'html.parser')
    badge = text(photo.select_one('.ribbon-inner')).upper()
    image = photo.select_one('img[data-status]')
    code = image.get('data-status', '') if image else ''
    if not re.fullmatch(r'[A-Z]{1,4}', code):
        raise ValueError('Missing or invalid inventory status code')
    status = 'Demo' if badge == 'DEMO' and code == 'I' else STATUS.get(code, '')
    src = image.get('src', '') if image else ''
    url = urlsplit(src)
    photo_url = src if url.netloc == 'dealerships.virtualyard.com.au' and url.scheme == 'https' and 'placeholder' not in src else ''
    price_cell = BeautifulSoup(row[5], 'html.parser')
    tag = price_cell.find('strong')
    price = text(tag)
    if tag:
        tag.extract()
    basis = {'Exc. Gov. Charges':'EGC', 'Drive Away':'DAP'}.get(text(price_cell), '')
    numeric_price = re.fullmatch(r'\$\s*([\d,]+(?:\.\d{1,2})?)', price)
    amount = float(numeric_price[1].replace(',', '')) if numeric_price else None
    raw_vin = fields.get('VIN#', '').strip().upper()
    vin = raw_vin if re.fullmatch(r'[A-HJ-NPR-Z0-9]{17}', raw_vin) else ''
    reg = fields.get('Reg#', '').strip().upper()
    reg = reg if re.fullmatch(r'[A-Z0-9][A-Z0-9 -]{1,10}', reg) and reg not in ('NO REGO', 'UNREG', 'TBA', 'N/A') else ''
    odo = fields.get('Kms', '').replace(',', '')
    title = text(anchor)
    return {
        'id': vehicle_id, 'stock': stock, 'title': title, 'site': SITE,
        'status': status, 'statusCode': code, 'badge': badge,
        'condition': 'Demo' if badge == 'DEMO' else '',
        'vin': vin, 'rego': reg, 'odometer': int(odo) if odo.isdigit() else None,
        'listedPrice': price, 'amount': amount, 'priceBasis': basis, 'photo': photo_url,
        'build': fields.get('Built', ''), 'body': fields.get('Body', ''),
        'specs': title_fields(title),
    }


def main():
    parser = argparse.ArgumentParser(description='Extract BYD Nunawading vehicle inventory from Virtual Yard response pages.')
    parser.add_argument('pages', type=Path, nargs='+')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--allow-incomplete', action='store_true', help='Keep complete rows from truncated or incomplete exports')
    args = parser.parse_args()
    rows = []
    hashes = []
    totals = set()
    for page in args.pages:
        data, digest, total = read_page(page, args.allow_incomplete)
        hashes.append(digest)
        if total is not None:
            totals.add(total)
        rows.extend(parse_vehicle(row) for row in data)
    if not rows or any(len({r[key].upper() for r in rows}) != len(rows) for key in ('id', 'stock')):
        raise ValueError('Inventory must contain rows with distinct vehicle IDs and stock numbers')
    if len(totals) > 1:
        raise ValueError('Inconsistent Virtual Yard record count across pages')
    total = next(iter(totals), None)
    if total is not None and len(rows) > total:
        raise ValueError('Export contains more rows than Virtual Yard reported')
    if not args.allow_incomplete and len(rows) != total:
        raise ValueError('Export is incomplete. Pass all pages or explicitly allow a partial import.')
    args.output.write_text(
        json.dumps({'site': SITE, 'sourceCount': total, 'hashes': hashes, 'rows': rows}, ensure_ascii=False),
        encoding='utf-8',
    )
    print(json.dumps({
        'rows': len(rows), 'reportedRows': total, 'statuses': dict(Counter(r['status'] or 'unknown' for r in rows)),
        'withoutTitle': dict(Counter(r['status'] or 'unknown' for r in rows if not r['title'])),
    }))


if __name__ == '__main__':
    main()
