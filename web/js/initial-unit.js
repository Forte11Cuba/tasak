// The unit the page opens with: the URL's ?unit= if it is one of `units` (UNITS, in shared/units.js),
// else USD/. `units` is passed in, so that node --test can load this without the site built
export function initialUnit(requested, units) {
  const unit = (requested || '').toLowerCase();
  return Object.hasOwn(units, unit) ? unit : 'usd';
}
