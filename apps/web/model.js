const sampleItems = [
  { id: 1, name: 'Playera básica', icon: 'shirt', price: 12000, stock: 12 },
  { id: 2, name: 'Tote de lona', icon: 'bag', price: 6500, stock: 8 },
  { id: 3, name: 'Gorra negra', icon: 'hat', price: 9000, stock: 2 },
  { id: 4, name: 'Chamarra denim', icon: 'jacket', price: 25000, stock: 0 }
];

export const currency = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' });
export const money = cents => currency.format(cents / 100);
export const dateLabel = new Intl.DateTimeFormat('es-MX', { day: 'numeric', month: 'short' });
export const timeLabel = new Intl.DateTimeFormat('es-MX', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function sampleLine(index, quantity = 1) {
  const { name, price } = sampleItems[index];
  return { name, price, quantity };
}

function sampleSale(id, hour, minute, state, lines, daysAgo = 0) {
  const date = new Date();
  date.setDate(date.getDate() - daysAgo);
  date.setHours(hour, minute, 0, 0);
  return { id, date, state, lines, total: lineTotal(lines), concept: saleConcept(lines) };
}

export function initialData() {
  return {
    products: sampleItems.map(item => ({ ...item })),
    sales: [
      sampleSale(24, 14, 32, 'Pagada', [sampleLine(0), sampleLine(1)]),
      sampleSale(23, 14, 10, 'Pendiente', [sampleLine(3)]),
      sampleSale(22, 13, 54, 'Pagada', [sampleLine(0)]),
      sampleSale(21, 12, 46, 'Pagada', [sampleLine(1)]),
      sampleSale(20, 17, 16, 'Pagada', [sampleLine(2)], 1)
    ]
  };
}

export function lineTotal(lines) {
  return lines.reduce((total, item) => total + item.price * item.quantity, 0);
}

export function saleConcept(lines) {
  const count = lines.reduce((total, line) => total + line.quantity, 0);
  return count === 1 ? lines[0].name : count + ' productos';
}

export function stockState(stock, trackStock = true) {
  if (!trackStock || stock == null) return 'Disponible';
  if (stock <= 0) return 'Agotado';
  return stock <= 2 ? 'Pocas piezas' : 'Disponible';
}

export function parseCents(value) {
  const parts = String(value).trim().match(/^(\d{1,5})(?:[.,](\d{1,2}))?$/);
  if (!parts) return null;
  const cents = Number(parts[1]) * 100 + Number((parts[2] ?? '').padEnd(2, '0'));
  return cents > 0 ? cents : null;
}

export function dateInPeriod(date, days) {
  const first = new Date();
  first.setHours(0, 0, 0, 0);
  first.setDate(first.getDate() - days + 1);
  return date >= first;
}

export function searchMatches(value, query) {
  const normalize = text => text.toLocaleLowerCase('es-MX').normalize('NFD').replace(/\p{M}/gu, '');
  return normalize(value).includes(normalize(query.trim()));
}

export function saleNumber(id) {
  return '#' + String(id).padStart(3, '0');
}
