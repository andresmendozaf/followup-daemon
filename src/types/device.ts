export type DeviceType = 'computer' | 'ip-camera';

export interface SimulatedDevice {
  readonly deviceId: string;
  readonly deviceType: DeviceType;
  connected: boolean;
}
