'use strict';

// Fills in the contact email on the legal pages.
(async () => {
  try {
    const res = await fetch('/api/options');
    const { contactEmail } = await res.json();
    if (!contactEmail) return;
    for (const link of document.querySelectorAll('[data-contact-link]')) {
      link.href = `mailto:${contactEmail}`;
      link.textContent = contactEmail;
    }
  } catch {
    /* the links still point to the contact page */
  }
})();
