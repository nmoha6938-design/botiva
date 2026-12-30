import 'express';

declare global {
  namespace Express {
    interface Request {
      user?: any;
      session?: any;
      isOwner?: boolean;
      isAdmin?: boolean;
      adminPerms?: string[];
      bannedUser?: any;
    }
  }
}

export {};
