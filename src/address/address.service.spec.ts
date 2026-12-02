
import { Test, TestingModule } from '@nestjs/testing';
import {
  NotFoundException,
  ForbiddenException,
} from '@nestjs/common';

import { AddressService } from './address.service';
import { PrismaService } from '../prisma/prisma.service';
import { CreateAddressDto } from './dto/create-address.dto';
import { UpdateAddressDto } from './dto/update-address.dto';

describe('AddressService', () => {
  let service: AddressService;

  const mockPrismaService = {
    address: {
      count: jest.fn(),
      create: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      delete: jest.fn(),
    },
  };

  beforeEach(async () => {
    jest.clearAllMocks();

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        AddressService,
        {
          provide: PrismaService,
          useValue: mockPrismaService,
        },
      ],
    }).compile();

    service = module.get<AddressService>(AddressService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // =====================================
  // CREATE
  // =====================================

  describe('create', () => {
    it('should make the first address default automatically', async () => {
      const userId = 'user-123';

      const createAddressDto = {
        city: 'Mysuru',
        isDefault: false,
      } as CreateAddressDto;

      const mockAddress = {
        id: 'address-123',
        userId,
        city: 'Mysuru',
        isDefault: true,
      };

      mockPrismaService.address.count.mockResolvedValue(0);
      mockPrismaService.address.updateMany.mockResolvedValue({ count: 0 });
      mockPrismaService.address.create.mockResolvedValue(mockAddress);

      const result = await service.create(userId, createAddressDto);

      expect(mockPrismaService.address.count).toHaveBeenCalledWith({
        where: { userId },
      });

      expect(mockPrismaService.address.create).toHaveBeenCalledWith({
        data: {
          ...createAddressDto,
          userId,
          isDefault: true,
        },
      });

      expect(result).toEqual({
        message: 'Address added successfully',
        address: mockAddress,
      });
    });

    it('should not make another address default automatically', async () => {
      const userId = 'user-123';

      const createAddressDto = {
        city: 'Bengaluru',
      } as CreateAddressDto;

      const mockAddress = {
        id: 'address-456',
        userId,
        city: 'Bengaluru',
        isDefault: false,
      };

      mockPrismaService.address.count.mockResolvedValue(2);
      mockPrismaService.address.create.mockResolvedValue(mockAddress);

      const result = await service.create(userId, createAddressDto);

      expect(mockPrismaService.address.count).toHaveBeenCalledWith({
        where: { userId },
      });

      expect(mockPrismaService.address.create).toHaveBeenCalledWith({
        data: {
          ...createAddressDto,
          userId,
          isDefault: false,
        },
      });

      expect(mockPrismaService.address.updateMany).not.toHaveBeenCalled();
      expect(result.address.isDefault).toBe(false);
    });

    it('should make the new address default when explicitly requested', async () => {
      const userId = 'user-123';

      const createAddressDto = {
        city: 'Chennai',
        isDefault: true,
      } as CreateAddressDto;

      const mockAddress = {
        id: 'address-789',
        userId,
        city: 'Chennai',
        isDefault: true,
      };

      mockPrismaService.address.count.mockResolvedValue(2);
      mockPrismaService.address.updateMany.mockResolvedValue({ count: 2 });
      mockPrismaService.address.create.mockResolvedValue(mockAddress);

      const result = await service.create(userId, createAddressDto);

      expect(mockPrismaService.address.updateMany).toHaveBeenCalledWith({
        where: { userId },
        data: { isDefault: false },
      });

      expect(mockPrismaService.address.create).toHaveBeenCalledWith({
        data: {
          ...createAddressDto,
          userId,
          isDefault: true,
        },
      });

      expect(result.address.isDefault).toBe(true);
    });
  });

  // =====================================
  // FIND ALL
  // =====================================

  describe('findAll', () => {
    it('should return all addresses belonging to a user', async () => {
      const userId = 'user-123';

      const mockAddresses = [
        {
          id: 'address-1',
          userId,
          city: 'Mysuru',
          isDefault: true,
        },
        {
          id: 'address-2',
          userId,
          city: 'Bengaluru',
          isDefault: false,
        },
      ];

      mockPrismaService.address.findMany.mockResolvedValue(mockAddresses);

      const result = await service.findAll(userId);

      expect(mockPrismaService.address.findMany).toHaveBeenCalledWith({
        where: { userId },
        orderBy: [
          { isDefault: 'desc' },
          { createdAt: 'desc' },
        ],
      });

      expect(result).toEqual(mockAddresses);
    });
  });

  // =====================================
  // FIND ONE
  // =====================================

  describe('findOne', () => {
    it('should return an address when it belongs to the user', async () => {
      const userId = 'user-123';
      const addressId = 'address-123';

      const mockAddress = {
        id: addressId,
        userId,
        city: 'Mysuru',
        isDefault: true,
      };

      mockPrismaService.address.findUnique.mockResolvedValue(mockAddress);

      const result = await service.findOne(userId, addressId);

      expect(mockPrismaService.address.findUnique).toHaveBeenCalledWith({
        where: { id: addressId },
      });

      expect(result).toEqual(mockAddress);
    });

    it('should throw NotFoundException when address does not exist', async () => {
      const userId = 'user-123';
      const addressId = 'address-999';

      mockPrismaService.address.findUnique.mockResolvedValue(null);

      await expect(
        service.findOne(userId, addressId),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw ForbiddenException when address belongs to another user', async () => {
      const userId = 'user-123';
      const addressId = 'address-123';

      const mockAddress = {
        id: addressId,
        userId: 'another-user-456',
        city: 'Mysuru',
        isDefault: true,
      };

      mockPrismaService.address.findUnique.mockResolvedValue(mockAddress);

      await expect(
        service.findOne(userId, addressId),
      ).rejects.toThrow(ForbiddenException);
    });
  });

  // =====================================
  // UPDATE
  // =====================================

  describe('update', () => {
    it('should update an address successfully', async () => {
      const userId = 'user-123';
      const addressId = 'address-123';

      const existingAddress = {
        id: addressId,
        userId,
        city: 'Mysuru',
        isDefault: false,
      };

      const updateAddressDto = {
        city: 'Bengaluru',
      } as UpdateAddressDto;

      const updatedAddress = {
        ...existingAddress,
        city: 'Bengaluru',
      };

      mockPrismaService.address.findUnique.mockResolvedValue(existingAddress);
      mockPrismaService.address.update.mockResolvedValue(updatedAddress);

      const result = await service.update(
        userId,
        addressId,
        updateAddressDto,
      );

      expect(mockPrismaService.address.update).toHaveBeenCalledWith({
        where: { id: addressId },
        data: updateAddressDto,
      });

      expect(result).toEqual({
        message: 'Address updated successfully',
        address: updatedAddress,
      });
    });

    it('should throw NotFoundException when address does not exist', async () => {
      mockPrismaService.address.findUnique.mockResolvedValue(null);

      await expect(
        service.update(
          'user-123',
          'address-999',
          {} as UpdateAddressDto,
        ),
      ).rejects.toThrow(NotFoundException);
    });

    it('should throw ForbiddenException when address belongs to another user', async () => {
      const existingAddress = {
        id: 'address-123',
        userId: 'another-user-456',
        city: 'Mysuru',
        isDefault: false,
      };

      mockPrismaService.address.findUnique.mockResolvedValue(existingAddress);

      await expect(
        service.update(
          'user-123',
          'address-123',
          { city: 'Bengaluru' } as UpdateAddressDto,
        ),
      ).rejects.toThrow(ForbiddenException);

      expect(mockPrismaService.address.update).not.toHaveBeenCalled();
    });

    it('should clear previous defaults when updating an address to default', async () => {
      const userId = 'user-123';
      const addressId = 'address-123';

      const existingAddress = {
        id: addressId,
        userId,
        city: 'Mysuru',
        isDefault: false,
      };

      const updateAddressDto = {
        isDefault: true,
      } as UpdateAddressDto;

      const updatedAddress = {
        ...existingAddress,
        isDefault: true,
      };

      mockPrismaService.address.findUnique.mockResolvedValue(existingAddress);
      mockPrismaService.address.updateMany.mockResolvedValue({ count: 2 });
      mockPrismaService.address.update.mockResolvedValue(updatedAddress);

      const result = await service.update(
        userId,
        addressId,
        updateAddressDto,
      );

      expect(mockPrismaService.address.updateMany).toHaveBeenCalledWith({
        where: { userId },
        data: { isDefault: false },
      });

      expect(mockPrismaService.address.update).toHaveBeenCalledWith({
        where: { id: addressId },
        data: updateAddressDto,
      });

      expect(result.address.isDefault).toBe(true);
    });
  });

  // =====================================
  // REMOVE
  // =====================================

  describe('remove', () => {
    it('should delete a non-default address successfully', async () => {
      const userId = 'user-123';
      const addressId = 'address-123';

      const existingAddress = {
        id: addressId,
        userId,
        city: 'Mysuru',
        isDefault: false,
      };

      mockPrismaService.address.findUnique.mockResolvedValue(existingAddress);
      mockPrismaService.address.delete.mockResolvedValue(existingAddress);

      const result = await service.remove(userId, addressId);

      expect(mockPrismaService.address.delete).toHaveBeenCalledWith({
        where: { id: addressId },
      });

      expect(mockPrismaService.address.findFirst).not.toHaveBeenCalled();

      expect(result).toEqual({
        message: 'Address deleted successfully',
      });
    });

    it('should assign the default to the newest remaining address when deleting the default', async () => {
      const userId = 'user-123';
      const addressId = 'address-123';

      const existingAddress = {
        id: addressId,
        userId,
        city: 'Mysuru',
        isDefault: true,
      };

      const latestAddress = {
        id: 'address-456',
        userId,
        city: 'Bengaluru',
        isDefault: false,
      };

      mockPrismaService.address.findUnique.mockResolvedValue(existingAddress);
      mockPrismaService.address.delete.mockResolvedValue(existingAddress);
      mockPrismaService.address.findFirst.mockResolvedValue(latestAddress);
      mockPrismaService.address.update.mockResolvedValue({
        ...latestAddress,
        isDefault: true,
      });

      const result = await service.remove(userId, addressId);

      expect(mockPrismaService.address.findFirst).toHaveBeenCalledWith({
        where: { userId },
        orderBy: { createdAt: 'desc' },
      });

      expect(mockPrismaService.address.update).toHaveBeenCalledWith({
        where: { id: latestAddress.id },
        data: { isDefault: true },
      });

      expect(result).toEqual({
        message: 'Address deleted successfully',
      });
    });

    it('should not update another address when no addresses remain', async () => {
      const userId = 'user-123';
      const addressId = 'address-123';

      const existingAddress = {
        id: addressId,
        userId,
        city: 'Mysuru',
        isDefault: true,
      };

      mockPrismaService.address.findUnique.mockResolvedValue(existingAddress);
      mockPrismaService.address.delete.mockResolvedValue(existingAddress);
      mockPrismaService.address.findFirst.mockResolvedValue(null);

      const result = await service.remove(userId, addressId);

      expect(mockPrismaService.address.findFirst).toHaveBeenCalled();
      expect(mockPrismaService.address.update).not.toHaveBeenCalled();

      expect(result).toEqual({
        message: 'Address deleted successfully',
      });
    });

    it('should throw NotFoundException when address does not exist', async () => {
      mockPrismaService.address.findUnique.mockResolvedValue(null);

      await expect(
        service.remove('user-123', 'address-999'),
      ).rejects.toThrow(NotFoundException);

      expect(mockPrismaService.address.delete).not.toHaveBeenCalled();
    });

    it('should throw ForbiddenException when address belongs to another user', async () => {
      const existingAddress = {
        id: 'address-123',
        userId: 'another-user-456',
        city: 'Mysuru',
        isDefault: false,
      };

      mockPrismaService.address.findUnique.mockResolvedValue(existingAddress);

      await expect(
        service.remove('user-123', 'address-123'),
      ).rejects.toThrow(ForbiddenException);

      expect(mockPrismaService.address.delete).not.toHaveBeenCalled();
    });
  });

  // =====================================
  // SET DEFAULT
  // =====================================

  describe('setDefault', () => {
    it('should set the selected address as default', async () => {
      const userId = 'user-123';
      const addressId = 'address-123';

      const existingAddress = {
        id: addressId,
        userId,
        city: 'Mysuru',
        isDefault: false,
      };

      const updatedAddress = {
        ...existingAddress,
        isDefault: true,
      };

      mockPrismaService.address.findUnique.mockResolvedValue(existingAddress);
      mockPrismaService.address.updateMany.mockResolvedValue({ count: 2 });
      mockPrismaService.address.update.mockResolvedValue(updatedAddress);

      const result = await service.setDefault(userId, addressId);

      expect(mockPrismaService.address.updateMany).toHaveBeenCalledWith({
        where: { userId },
        data: { isDefault: false },
      });

      expect(mockPrismaService.address.update).toHaveBeenCalledWith({
        where: { id: addressId },
        data: { isDefault: true },
      });

      expect(result).toEqual({
        message: 'Default address updated successfully',
        address: updatedAddress,
      });
    });

    it('should throw NotFoundException when address does not exist', async () => {
      mockPrismaService.address.findUnique.mockResolvedValue(null);

      await expect(
        service.setDefault('user-123', 'address-999'),
      ).rejects.toThrow(NotFoundException);

      expect(mockPrismaService.address.updateMany).not.toHaveBeenCalled();
    });

    it('should throw ForbiddenException when address belongs to another user', async () => {
      const existingAddress = {
        id: 'address-123',
        userId: 'another-user-456',
        city: 'Mysuru',
        isDefault: false,
      };

      mockPrismaService.address.findUnique.mockResolvedValue(existingAddress);

      await expect(
        service.setDefault('user-123', 'address-123'),
      ).rejects.toThrow(ForbiddenException);

      expect(mockPrismaService.address.updateMany).not.toHaveBeenCalled();
      expect(mockPrismaService.address.update).not.toHaveBeenCalled();
    });
  });
});
