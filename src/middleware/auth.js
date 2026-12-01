import jwt from 'jsonwebtoken';
import { prisma } from '../lib/prisma.js';

export const auth = (required = true) => async (req, res, next) => {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token) return required ? res.status(401).json({ message: 'Please log in.' }) : next();
  try {
    const { id } = jwt.verify(token, process.env.JWT_SECRET);
    const user = await prisma.user.findUnique({ where: { id } });
    if (!user || !user.active) throw new Error('inactive');
    req.user = user;
    next();
  } catch {
    return required ? res.status(401).json({ message: 'Session expired. Please log in again.' }) : next();
  }
};
export const staff = (req, res, next) =>
  ['ADMIN', 'STAFF'].includes(req.user?.role) ? next() : res.status(403).json({ message: 'Admin access only.' });
export const adminOnly = (req, res, next) =>
  req.user?.role === 'ADMIN' ? next() : res.status(403).json({ message: 'Only an admin can do this.' });
