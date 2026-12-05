/**
 * server/config/perks.js — the perk shop's prices, owned by the server.
 *
 * Before 5 Dec the redeem route took `cost` from the request body, so a student could send cost 0 (or a negative
 * cost, which ADDED points) and redeem "5% Hike in Attendance" as often as they liked. The client's price list is
 * now display only: the server looks the perk up by id, charges this price, and refuses unknown ids.
 */
const PERKS = Object.freeze({
  perk_late: Object.freeze({ name: 'Late Permission', cost: 700 }),
  perk_half: Object.freeze({ name: 'Half-Day Permission', cost: 900 }),
  perk_att: Object.freeze({ name: '5% Hike in Attendance', cost: 1300, attendanceIncrement: 5.0 })
});

const PERK_VALID_DAYS = 7;

class PerkError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

/**
 * Redeem one perk for a user. The points check and the deduction are one conditional update inside a
 * transaction, so two requests sent at once cannot both spend the same points.
 * @param {object} db Prisma client (anything with $transaction and user.updateMany/findUnique/update)
 */
async function redeemPerk(db, userId, perkId) {
  const perk = Object.prototype.hasOwnProperty.call(PERKS, perkId) ? PERKS[perkId] : null;
  if (!perk) throw new PerkError(400, 'Unknown perk.');

  return db.$transaction(async (tx) => {
    const charged = await tx.user.updateMany({
      where: { id: userId, points: { gte: perk.cost } },
      data: { points: { decrement: perk.cost } }
    });
    if (!charged.count) {
      const exists = await tx.user.findUnique({ where: { id: userId }, select: { id: true } });
      if (!exists) throw new PerkError(404, 'User not found');
      throw new PerkError(400, 'Insufficient points to redeem this perk.');
    }

    const user = await tx.user.findUnique({ where: { id: userId } });
    const crypto = require('crypto');
    const uniqueId = 'PRK-' + crypto.randomBytes(3).toString('hex').toUpperCase() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
    const expiryDate = new Date();
    expiryDate.setDate(expiryDate.getDate() + PERK_VALID_DAYS);
    const newPerk = { id: perkId, name: perk.name, cost: perk.cost, redeemedAt: new Date(), uniqueId, expiryDate, status: 'UNUSED', downloaded: false };

    const unlockedPerks = Array.isArray(user.unlockedPerks) ? user.unlockedPerks : [];
    const data = { unlockedPerks: [...unlockedPerks, newPerk] };
    if (perk.attendanceIncrement) data.attendancePct = { increment: perk.attendanceIncrement };

    const updated = await tx.user.update({ where: { id: userId }, data });
    return { perk: newPerk, remainingPoints: updated.points, attendancePct: updated.attendancePct };
  });
}

module.exports = { PERKS, PERK_VALID_DAYS, PerkError, redeemPerk };
