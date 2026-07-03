import bcrypt from 'bcryptjs';
import express from 'express';
import mongoose from 'mongoose';
import { requireAuth, requireRole } from '../../shared/middleware/auth.js';
import { recordAudit } from '../audit/audit.service.js';
import { Application } from '../applications/application.model.js';
import { Candidate } from '../candidates/candidate.model.js';
import { User } from './user.model.js';

export const usersRouter = express.Router();

usersRouter.use(requireAuth);
usersRouter.use(requireRole('admin'));

function publicUser(user, candidateCount = 0) {
  return {
    id: String(user._id),
    name: user.name,
    email: user.email,
    role: user.role,
    status: user.status,
    candidateCount,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt
  };
}

usersRouter.get('/', async (req, res, next) => {
  try {
    const { role, status = 'active' } = req.query;
    const query = {};
    if (role) query.role = role;
    if (status) query.status = status;

    const users = await User.find(query).sort({ createdAt: -1 }).lean();
    const userIds = users.map((user) => user._id);
    const counts = userIds.length
      ? await Candidate.aggregate([
          { $match: { createdBy: { $in: userIds } } },
          { $group: { _id: '$createdBy', count: { $sum: 1 } } }
        ])
      : [];
    const countsByUserId = new Map(counts.map((count) => [String(count._id), count.count]));

    res.json({ users: users.map((user) => publicUser(user, countsByUserId.get(String(user._id)) || 0)) });
  } catch (error) {
    next(error);
  }
});

usersRouter.post('/', async (req, res, next) => {
  try {
    const { name, email, password, role = 'recruiter' } = req.body;

    if (!name || !email || !password) {
      return res.status(400).json({ message: 'Name, email, and password are required.' });
    }

    if (!['admin', 'recruiter'].includes(role)) {
      return res.status(400).json({ message: 'Invalid user role.' });
    }

    const passwordHash = await bcrypt.hash(String(password), 12);
    const user = await User.create({
      name,
      email,
      passwordHash,
      role,
      status: 'active'
    });

    await recordAudit({
      actor: req.user,
      action: 'user.create',
      entityType: 'user',
      entityId: user._id,
      metadata: { role: user.role, email: user.email }
    });

    res.status(201).json({ user: publicUser(user) });
  } catch (error) {
    next(error);
  }
});

usersRouter.post('/:id/reset-password', async (req, res, next) => {
  try {
    const { password } = req.body;

    if (!password || String(password).length < 6) {
      return res.status(400).json({ message: 'New password must be at least 6 characters.' });
    }

    const user = await User.findOne({ _id: req.params.id, role: 'recruiter' });
    if (!user) return res.status(404).json({ message: 'Recruiter not found.' });

    user.passwordHash = await bcrypt.hash(String(password), 12);
    await user.save();

    await recordAudit({
      actor: req.user,
      action: 'user.password_reset',
      entityType: 'user',
      entityId: user._id,
      metadata: { role: user.role, email: user.email }
    });

    res.json({ user: publicUser(user) });
  } catch (error) {
    next(error);
  }
});

usersRouter.patch('/:id', async (req, res, next) => {
  try {
    const updates = {};
    if (req.body.name) updates.name = req.body.name;
    if (req.body.status && ['active', 'disabled'].includes(req.body.status)) updates.status = req.body.status;
    if (req.body.role && ['admin', 'recruiter'].includes(req.body.role)) updates.role = req.body.role;

    const user = await User.findByIdAndUpdate(req.params.id, updates, { new: true, runValidators: true });
    if (!user) return res.status(404).json({ message: 'User not found.' });

    await recordAudit({
      actor: req.user,
      action: 'user.update',
      entityType: 'user',
      entityId: user._id,
      metadata: updates
    });

    res.json({ user: publicUser(user) });
  } catch (error) {
    next(error);
  }
});

usersRouter.delete('/:id', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ message: 'User not found.' });
    }

    if (String(req.user.id) === String(req.params.id)) {
      return res.status(400).json({ message: 'You cannot delete your own admin profile.' });
    }

    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ message: 'User not found.' });

    if (user.role === 'admin') {
      const remainingAdmins = await User.countDocuments({
        _id: { $ne: user._id },
        role: 'admin',
        status: 'active'
      });

      if (remainingAdmins === 0) {
        return res.status(400).json({ message: 'At least one active admin must remain.' });
      }
    }

    const transferToUserId = req.body?.transferToUserId || req.query.transferToUserId;
    const ownedCandidateIds = await Candidate.find({ createdBy: user._id }).distinct('_id');
    const candidateCount = ownedCandidateIds.length;
    let transferToUser = null;

    if (candidateCount > 0) {
      if (!transferToUserId) {
        return res.status(409).json({
          message: `${user.name} owns ${candidateCount} candidate profile${candidateCount === 1 ? '' : 's'}. Transfer them before deleting this profile.`,
          candidateCount,
          requiresTransfer: true
        });
      }

      if (!mongoose.isValidObjectId(transferToUserId) || String(transferToUserId) === String(user._id)) {
        return res.status(400).json({ message: 'Select a different active user to receive the candidates.' });
      }

      transferToUser = await User.findOne({
        _id: transferToUserId,
        status: 'active',
        role: { $in: ['admin', 'recruiter'] }
      });

      if (!transferToUser) {
        return res.status(400).json({ message: 'Transfer target must be an active admin or recruiter.' });
      }

      await Promise.all([
        Candidate.updateMany(
          { _id: { $in: ownedCandidateIds } },
          { createdBy: transferToUser._id, createdByRole: transferToUser.role }
        ),
        Application.updateMany(
          { candidateId: { $in: ownedCandidateIds } },
          { recruiterId: transferToUser._id }
        )
      ]);
    }

    await User.deleteOne({ _id: user._id });

    await recordAudit({
      actor: req.user,
      action: 'user.delete',
      entityType: 'user',
      entityId: user._id,
      metadata: {
        deletedEmail: user.email,
        deletedRole: user.role,
        transferredCandidates: candidateCount,
        transferToUserId: transferToUser ? String(transferToUser._id) : null
      }
    });

    return res.json({
      deleted: true,
      user: publicUser(user, candidateCount),
      transferredCandidates: candidateCount,
      transferToUser: transferToUser ? publicUser(transferToUser) : null
    });
  } catch (error) {
    return next(error);
  }
});
