'use strict';

const account = document.getElementById('completed-order-settlements');
const schedules = document.getElementById('merchant-settlement-schedules');
const sections = [account, schedules];
const links = document.querySelectorAll('.merchant-finance-nav a');
function openSection() {
  if (location.hash === '#company-cashboxes') {
    location.replace('/pages/financial-management.html#company-cashboxes');
    return;
  }
  const active = sections.find(section => '#' + section.id === location.hash) ?? account;
  for (const section of sections) section.hidden = section !== active;
  for (const link of links) {
    if (link.hash === '#' + active.id) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
  active.open = true;
}
openSection();
window.addEventListener('hashchange', openSection);
