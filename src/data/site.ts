// Facts and links used on every page. Wording and addresses are copied from the
// current live site so the migration changes as little as possible.

export type Office = {
  name: string;
  lines: string[];
  mapUrl: string;
  page?: { label: string; href: string };
};

export const site = {
  name: 'Pathfinder Injury Law',
  tagline: "Virginia Workers' Comp Lawyer",
  phoneDisplay: '(804) 505-0633',
  phoneHeader: '804-505-0633',
  phoneHref: 'tel:+18045050633',
  // Opens the phone's texting app with a first line the person can edit or erase; nothing sends until they press
  // Send. The line tells the firm the text came from the website. "?&body=" is the form both iPhone and Android read.
  smsHref: 'sms:+18045050633?&body=' + encodeURIComponent('Hi, I’m texting from your website.'),
  // The firm takes calls, texts, and email Mon to Fri, 9 to 5. Meetings at both offices are
  // by appointment only (Bryn, Nov 2, 2026). contactHours feeds the schema's ContactPoint.
  offices: [
    {
      name: 'Richmond',
      lines: ['8010 Ridge Road, Suite A', 'Richmond, VA 23229'],
      mapUrl: 'https://www.google.com/maps/search/?api=1&query=8010+Ridge+Road+Suite+A+Richmond+VA+23229',
    },
    {
      name: 'Chincoteague',
      lines: ['6294 Cropper Street', 'Chincoteague, VA 23336'],
      mapUrl: 'https://www.google.com/maps/search/?api=1&query=6294+Cropper+Street+Chincoteague+VA+23336',
      // Page for people who work on the Eastern Shore; linked from the Location and Contact cards.
      page: { label: 'Eastern Shore Workers’ Comp Lawyer', href: '/eastern-shore-workers-comp-lawyer/' },
    },
  ] as Office[],
  hours: ['Calls, texts, and email: Mon to Fri, 9 to 5', 'Meetings by appointment only', 'Video Consultations Avail.'],
  contactHours: {
    days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
    opens: '09:00',
    closes: '17:00',
  },
  social: [
    { name: 'Facebook', url: 'https://www.facebook.com/PathfinderInjuryLaw/' },
    { name: 'LinkedIn', url: 'https://www.linkedin.com/in/brynswartz' },
    { name: 'YouTube', url: 'https://www.youtube.com/channel/UCFV8IOmL8EqzD5z6Jh-ApPA' },
  ],
};

export type NavItem = { label: string; href: string; children?: NavItem[] };

// Same targets as the current live menu (all addresses unchanged).
// Main menu: five groups. "Home" is left out because the logo links home. Same targets as before.
export const nav: NavItem[] = [
  {
    label: 'About',
    href: '/about-us/',
    children: [
      { label: 'About Us', href: '/about-us/' },
      { label: 'Bryn Swartz', href: '/bryn-swartz/' },
      { label: 'Mandy Truman', href: '/mandy-truman/' },
      { label: 'Reviews', href: '/reviews/' },
      { label: 'Results', href: '/results/' },
    ],
  },
  {
    label: 'Cases We Handle',
    href: '/virginia-workers-comp-lawyer/',
    children: [
      { label: "Workers' Comp", href: '/virginia-workers-comp-lawyer/' },
      { label: "Workers' Comp Denials", href: '/how-to-appeal-a-workers-comp-denial-in-virginia/' },
      { label: 'Construction Accidents', href: '/virginia-construction-accident-lawyer/' },
      { label: 'Factory Accidents', href: '/virginia-factory-accident-lawyer/' },
      { label: 'Work Vehicle Accidents', href: '/car-accident-at-work-in-virginia/' },
      { label: 'Back Injuries', href: '/virginia-workers-comp-lawyer/virginia-back-injury-lawyer/' },
    ],
  },
  {
    label: 'Resources',
    href: '/virginia-workers-comp-faq/',
    children: [
      { label: 'FAQ', href: '/virginia-workers-comp-faq/' },
      { label: 'Blog', href: '/blog/' },
    ],
  },
  { label: 'Contact', href: '/contact/' },
  { label: 'Client Portal', href: '/client-portal/' },
];
