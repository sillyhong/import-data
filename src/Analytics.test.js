import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import Analytics from './Analytics';
import {
  getWebsiteAnalytics,
  getWebsiteAnalyticsIps,
  getWebsiteAnalyticsPaths,
  getWebsiteAnalyticsPathSources,
} from './API/analytics';

jest.mock('./API/analytics', () => ({
  getWebsiteAnalytics: jest.fn(),
  getWebsiteAnalyticsIps: jest.fn(),
  getWebsiteAnalyticsPaths: jest.fn(),
  getWebsiteAnalyticsPathSources: jest.fn(),
  lookupWebsiteAnalyticsGeoIp: jest.fn(),
}));

beforeEach(() => {
  jest.clearAllMocks();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: query => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: jest.fn(),
      removeListener: jest.fn(),
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
      dispatchEvent: jest.fn(),
    }),
  });
  getWebsiteAnalytics.mockImplementation(async ({ from, to }) => ({
    from,
    to,
    totals: { pv: 4, uv: 4 },
    daily: [],
    pages: [],
    referrers: [],
    devices: [],
    countries: [],
    cities: [],
    geoLookup: { pending: 0 },
    collector: { configured: true, logReadable: true, watching: true, liveStarted: true, historyComplete: true, healthy: true },
  }));
  getWebsiteAnalyticsIps.mockResolvedValue({ items: [], total: 0, page: 1, pageSize: 20 });
  getWebsiteAnalyticsPaths.mockImplementation(async ({ from, to, q, page, pageSize }) => ({
    from,
    to,
    search: q,
    page,
    pageSize,
    total: 1,
    items: [{ path: '/spanish/home', pv: 4, uv: 4 }],
  }));
  getWebsiteAnalyticsPathSources.mockImplementation(async ({ from, to, path, referrerPage, referrerPageSize, geoPage, geoPageSize }) => ({
    from,
    to,
    path,
    referrers: { page: referrerPage, pageSize: referrerPageSize, total: 1, items: [{ domain: 'search.example', pv: 3, uv: 3 }] },
    geographies: { page: geoPage, pageSize: geoPageSize, total: 1, items: [{ countryCode: 'SG', country: 'Singapore', region: '', city: 'Singapore', pv: 4, uv: 4 }] },
  }));
});

test('selected page path cannot be selected again and its source tables remain loaded', async () => {
  render(<Analytics />);
  fireEvent.click(await screen.findByRole('button', { name: '查看来源' }));

  expect(await screen.findByText('search.example')).toBeInTheDocument();
  const selectedPathButton = screen.getByRole('button', { name: '当前路径' });
  expect(selectedPathButton).toBeDisabled();
  expect(getWebsiteAnalyticsPathSources).toHaveBeenCalledTimes(1);

  fireEvent.click(selectedPathButton);
  await waitFor(() => expect(getWebsiteAnalyticsPathSources).toHaveBeenCalledTimes(1));
  expect(screen.getByText('search.example')).toBeInTheDocument();
});
