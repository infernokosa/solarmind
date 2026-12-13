/** Prints the app's own expected-power numbers on a grid, for scripts/pvlib_check.py to compare with pvlib. */
import { expectedPower, cellTemperature } from '../src/pv';
const rows = [];
for (const g of [200, 400, 600, 800, 1000, 1100]) for (const tm of [5, 15, 25, 35, 45, 55, 65]) {
  const tc = cellTemperature(tm, g);
  rows.push({ g, tm, tc, p: expectedPower(g, tc, 5) });
}
console.log(JSON.stringify(rows));
