// The unit the page opens with: the URL's ?unit= if it is one of the buttons' (index.html), else USD/.
// A platform's page has no units (its prices are currency per asset), so there it doesn't apply
const UNIT_BUTTONS = ['usd', 'btc', 'sat', 'btcusd'];

export function initialUnit(requested, platform = false) {
  const unit = (requested || '').toLowerCase();
  return !platform && UNIT_BUTTONS.includes(unit) ? unit : 'usd';
}
