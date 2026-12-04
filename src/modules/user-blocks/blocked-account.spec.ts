import { blockedAccountIdentity } from './user-blocks.service';

describe('blocked account identity', () => {
  it('shows a deleted account without a custom avatar or suspension', () => {
    const item = blockedAccountIdentity({
      id: 'user-1',
      displayName: 'Deleted user',
      deletedAt: new Date('2026-01-01T00:00:00.000Z'),
      profile: { avatarUrl: 'https://example.test/avatar.jpg' },
    });
    expect(item).toEqual({
      userId: 'user-1',
      displayName: 'Deleted user',
      avatarUrl: null,
      deleted: true,
    });
    expect(item).not.toHaveProperty('accountStatus');
    expect(item).not.toHaveProperty('blockedByThem');
  });

  it('keeps the display name and avatar for an active account', () => {
    const item = blockedAccountIdentity({
      id: 'user-2',
      displayName: 'Lina',
      deletedAt: null,
      profile: { avatarUrl: 'https://example.test/lina.jpg' },
    });
    expect(item.deleted).toBe(false);
    expect(item.displayName).toBe('Lina');
    expect(item.avatarUrl).toBe('https://example.test/lina.jpg');
  });
});
