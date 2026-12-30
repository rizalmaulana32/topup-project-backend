import { ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { QueryFailedError, Repository } from 'typeorm';
import { User, UserRole, UserStatus } from './entities/user.entity';

interface CreateUserParams {
  name: string;
  email: string;
  passwordHash: string;
  role: UserRole;
  status: UserStatus;
}

@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User)
    private readonly userRepository: Repository<User>,
  ) {}

  async findByEmail(email: string): Promise<User | null> {
    return this.userRepository.findOne({ where: { email } });
  }

  async findByIdOrFail(id: string): Promise<User | null> {
    return this.userRepository.findOne({ where: { id } });
  }

  async createUser(params: CreateUserParams): Promise<User> {
    const existing = await this.findByEmail(params.email);
    if (existing) {
      throw new ConflictException(
        `Email ${params.email} is already registered`,
      );
    }

    const user = this.userRepository.create(params);
    return this.userRepository.save(user);
  }

  async updateStatus(id: string, status: UserStatus): Promise<void> {
    await this.userRepository.update(id, { status });
  }

  async updatePasswordHash(id: string, passwordHash: string): Promise<void> {
    await this.userRepository.update(id, { passwordHash });
  }

  async updateAccount(
    id: string,
    changes: { name?: string; email?: string; passwordHash?: string },
  ): Promise<void> {
    const emailTaken = () =>
      new ConflictException(`Email ${changes.email} is already registered`);
    if (changes.email) {
      const existing = await this.findByEmail(changes.email);
      if (existing && existing.id !== id) {
        throw emailTaken();
      }
    }
    if (Object.keys(changes).length > 0) {
      try {
        await this.userRepository.update(id, changes);
      } catch (error) {
        // Same email taken in parallel: the unique index catches it.
        if (
          error instanceof QueryFailedError &&
          (error.driverError as { code?: string }).code === '23505'
        ) {
          throw emailTaken();
        }
        throw error;
      }
    }
  }

  /**
   * Frees up a deactivated user's email for reuse by a brand new
   * registration, without losing any historical data on this row
   * (commission_logs/transactions reference user_id, not email). Called
   * when an affiliate is soft-deleted - without this, the unique email
   * constraint permanently blocks that person (or anyone) from ever
   * registering with that email again, which surfaced as a real
   * "Email already registered" 409 (2026-10-10).
   */
  async archiveEmailForReuse(id: string): Promise<void> {
    const user = await this.findByIdOrFail(id);
    if (!user) {
      return;
    }
    await this.userRepository.update(id, {
      email: `deleted-${Date.now()}-${user.email}`,
    });
  }
}
