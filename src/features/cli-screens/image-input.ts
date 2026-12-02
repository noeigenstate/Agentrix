const IMAGE = /\[Image #(\d+)\]/g;

export const inputImageLabels = (text: string) => [...text.matchAll(IMAGE)].map(match => match[0]);

export const withoutImageLabels = (text: string) => text.replace(IMAGE, '');
export const hasImageLabel = (text: string) => withoutImageLabels(text) !== text;
