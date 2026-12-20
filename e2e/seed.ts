import { addDays } from '@lp/shared';
import type { Page } from '@playwright/test';

/** Run an action as the signed-in person, the way the app does. */
export async function act(page: Page, name: string, input: unknown = {}): Promise<any> {
  return page.evaluate(
    async ([action, body]) => {
      const { csrf } = await (await fetch('/api/session')).json();
      const r = await fetch(`/api/actions/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-csrf-token': csrf },
        body: JSON.stringify(body),
      });
      const answer = await r.json().catch(() => null);
      if (!r.ok) throw new Error(`${action}: ${r.status} ${JSON.stringify(answer)}`);
      return answer;
    },
    [name, input] as const,
  );
}
/** A household to look at: one of everything, dated around today. */
export async function seed(page: Page, today: string) {
  const on = (days: number): string => addDays(today, days),
    monthDay = (d: string) => ({ month: Number(d.slice(5, 7)), day: Number(d.slice(8)) });
  const me = (await act(page, 'family.list'))[0].id as string;
  const person = async (name: string, role: string, tint: number) =>
    (await act(page, 'members.create', { name, role, tint })).id as string;
  const sam = await person('Sam', 'adult', 1),
    noah = await person('Noah', 'teen', 2),
    ellie = await person('Ellie', 'kid', 3);
  await act(page, 'agents.save', { memberId: me, name: 'Atlas' });
  await act(page, 'agents.save', { memberId: noah, name: 'Scout' });
  const categories = await act(page, 'categories.list');
  const category = (i: number) => categories[i % categories.length].id as string;
  const contact = async (input: object) => (await act(page, 'contacts.create', input)).id as string;
  const gran = await contact({
    displayName: 'Ruth Alder',
    firstName: 'Ruth',
    lastName: 'Alder',
    tags: ['family'],
    notes: 'Alex’s grandmother',
    methods: [
      { kind: 'phone', label: 'Mobile', value: '(555) 010-0142', isPrimary: true },
      { kind: 'email', value: 'ruth@example.com', isPrimary: true },
    ],
  });
  const company = await contact({
    displayName: 'Diaz Plumbing and Heating',
    kind: 'organization',
    tags: ['home-services'],
    methods: [{ kind: 'url', value: 'https://plumbing.example.com' }],
  });
  const plumber = await contact({
    displayName: 'Marco Diaz',
    tags: ['home-services'],
    methods: [{ kind: 'phone', value: '(555) 010-0177', isPrimary: true }],
  });
  await act(page, 'contacts.add_job', { contactId: plumber, organizationId: company, jobTitle: 'Owner' });
  await act(page, 'contacts.add_address', {
    contactId: company,
    street: '40 Mill Road',
    city: 'Dover',
    region: 'Delaware',
    postalCode: '19901',
  });
  const household = (await act(page, 'contacts.save_household', { name: 'The Alder family', cardList: true })).id;
  await act(page, 'contacts.update', { id: gran, contactHouseholdId: household });
  await act(page, 'contacts.add_address', {
    contactHouseholdId: household,
    street: '12 Orchard Lane',
    city: 'Dover',
    region: 'DE',
    postalCode: '19904',
    isMailing: true,
  });
  const grandpa = await contact({ displayName: 'Walt Alder', tags: ['family'], contactHouseholdId: household });
  const spouse = (await act(page, 'contacts.list_relationship_types')).find(
    (t: { key: string }) => t.key === 'spouse-of',
  ).id;
  await act(page, 'contacts.relate', { fromContactId: gran, toContactId: grandpa, typeId: spouse });
  await act(page, 'contacts.add_note', { contactId: gran, noteType: 'gift-idea', body: 'Loves crossword books' });
  await contact({ displayName: 'A private friend', tags: ['friends'], visibility: 'only_me' });
  await act(page, 'contacts.add_date', {
    contactId: gran,
    kind: 'birthday',
    ...monthDay(today),
    year: 1948,
    dayOfNudge: true,
    taskTitle: 'Send Ruth a card',
    taskLeadDays: 10,
    taskAssigneeId: me,
  });
  await act(page, 'contacts.add_date', {
    contactId: plumber,
    kind: 'other',
    label: 'Boiler service',
    ...monthDay(on(12)),
    notifyDaysBefore: 7,
  });
  const trip = (
    await act(page, 'trips.create', {
      name: 'Lake week',
      destination: 'Deep Creek Lake, Maryland',
      startDate: on(20),
      endDate: on(26),
      budgetCents: 240000,
      travelerIds: [me, sam, noah, ellie],
    })
  ).id as string;
  await act(page, 'trips.add_itinerary_item', {
    tripId: trip,
    day: on(20),
    kind: 'drive',
    title: 'Drive to the lake',
    startsAt: '09:30',
  });
  await act(page, 'trips.add_itinerary_item', {
    tripId: trip,
    day: on(20),
    kind: 'stay',
    title: 'Check in at the cabin',
    startsAt: '16:00',
    confirmationCode: 'HMXK42Q9',
    details: 'The key is in the lockbox',
  });
  await act(page, 'trips.add_itinerary_item', {
    tripId: trip,
    day: on(21),
    kind: 'ticket',
    title: 'Ski lift passes',
    confirmationCode: 'WISP-88213',
  });
  for (const name of ['Snow boots', 'Board games', 'First aid kit'])
    await act(page, 'trips.add_packing_item', { tripId: trip, name });
  await act(page, 'trips.add_budget_line', { id: trip, name: 'Cabin deposit', amountCents: 60000 });
  await act(page, 'trips.create', { name: 'Grandparents in spring', travelerIds: [me, sam] });
  const project = (
    await act(page, 'projects.create', {
      name: 'Finish the basement',
      categoryId: category(0),
      startedOn: on(-40),
      targetDate: on(60),
      budgetPlannedCents: 850000,
      ownerIds: [me, sam],
      notes: 'Permit first, then framing.',
    })
  ).id as string;
  await act(page, 'projects.link', { id: project, to: { type: 'contact', id: plumber } });
  await act(page, 'projects.add_budget_line', { id: project, name: 'Lumber', amountCents: 213050 });
  const purchase = (
    await act(page, 'purchases.create', {
      item: 'Dishwasher',
      type: 'Appliance',
      location: 'Kitchen',
      store: 'Harbor Home',
      purchasedOn: on(-340),
      priceCents: 84900,
      model: 'DW80',
      serial: 'SN4471B902',
      orderNo: 'HH-20931',
    })
  ).id as string;
  await act(page, 'purchases.add_warranty', {
    purchaseId: purchase,
    name: 'Manufacturer, parts and labor',
    lengthMonths: 12,
    claimContactId: plumber,
  });
  await act(page, 'purchases.create', {
    item: 'Cordless drill',
    type: 'Tool',
    store: 'Tool Shed',
    purchasedOn: on(-30),
    priceCents: 12900,
  });
  const task = async (input: object) => (await act(page, 'tasks.create', input)).id as string;
  const first = await task({
    title: 'Call about the framing quote',
    categoryId: category(0),
    dueOn: on(2),
    priority: 'high',
    assigneeId: me,
    links: [
      { type: 'project', id: project },
      { type: 'contact', id: plumber },
    ],
  });
  await task({
    title: 'Change the furnace filter',
    categoryId: category(1),
    dueOn: today,
    assigneeId: me,
    repeat: { unit: 'month', every: 1, day: Number(today.slice(8)) },
  });
  await task({
    title: 'Book a kennel for the lake week',
    categoryId: category(2),
    dueOn: on(9),
    assigneeId: me,
    links: [{ type: 'trip', id: trip }],
  });
  await task({ title: 'Return library books', categoryId: category(1), dueOn: on(-1), assigneeId: me });
  await task({ title: 'Practice spelling words', categoryId: category(1), dueOn: on(1), assigneeId: ellie });
  const done = await task({
    title: 'Get the building permit',
    categoryId: category(0),
    assigneeId: me,
    links: [{ type: 'project', id: project }],
  });
  await act(page, 'tasks.complete', { id: done });
  await act(page, 'ids.create', {
    memberId: me,
    type: 'passport',
    number: 'X12345678',
    expiresOn: on(50),
    issuedOn: on(-3600),
    remindMonthsBefore: 9,
    visibility: 'person_and_adults',
    fields: { form: 'book', country: 'United States', surname: 'Alder', givenNames: 'Alex', placeOfBirth: 'Dover' },
  });
  await act(page, 'ids.create', {
    memberId: me,
    type: 'social_security',
    number: '123456789',
    visibility: 'only_me',
    fields: {},
  });
  await act(page, 'family.update_profile', {
    id: ellie,
    birthDate: on(-9 * 365),
    schoolOrWork: 'Hillcrest Elementary',
    allergies: 'Peanuts',
  });
  await act(page, 'documents.create_folder', { name: 'House papers' });
  return { me, sam, noah, ellie, gran, plumber, trip, project, purchase, first };
}
