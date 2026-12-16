// URL slugs made from titles.

export function slugify(text) {
  return text.toLowerCase().replace(/\s+/g, '-');
}

export function uniqueSlug(text, taken) {
  const slug = slugify(text);
  return taken.includes(slug) ? slug + '-1' : slug;
}
