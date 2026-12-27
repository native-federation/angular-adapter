import { shareAngularLocales } from './angular-locales.js';

describe('shareAngularLocales', () => {
  it('lists each locale as an entry point of @angular/common', () => {
    expect(shareAngularLocales(['de', 'fr'])).toEqual({
      secondaries: { include: ['locales/de', 'locales/fr'] },
    });
  });

  it('turns on glob matching for a key with a wildcard', () => {
    expect(shareAngularLocales(['de', 'fr*'])).toEqual({
      secondaries: { glob: true, include: ['locales/de', 'locales/fr*'] },
    });
  });

  it('names the replacement when it still gets the v4 options', () => {
    expect(() => shareAngularLocales(['de'], { legacy: true })).toThrow(/\.patch\(/);
  });
});
