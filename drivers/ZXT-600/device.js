'use strict';

// Add previous mode for RESUME Mode

const { ZwaveDevice } = require('homey-zwavedriver');

// Documentation: http://Products.Z-WaveAlliance.org/ProductManual/File?folder=&filename=Manuals/2553/BW8490_Installation_Guide_201700807.pdf

const MasterData = {
  Heat: {
    Mode: 'Heat',
    Setpoint: 'Heating 1',
  },
  Cool: {
    Mode: 'Cool',
    Setpoint: 'Cooling 1',
  },
  'Auto Changeover': {
    Mode: 'Auto Changeover',
    Setpoint: 'not supported',
  },
  'Dry Air': {
    Mode: 'Dry Air',
    Setpoint: 'Dry Air',
  },
  Off: {
    Mode: 'Off',
    Setpoint: 'not supported',
  },
  Resume: {
    Mode: 'Resume',
    Setpoint: 'not supported',
  },
  'Fan Only': {
    Mode: 'Fan Only',
    Setpoint: 'not supported',
  },
  AWAY: {
    Mode: 'AWAY',
    Setpoint: 'not supported',
  },
};

// Create Mode2Setpoint array based on MasterData array
const mapMode2Setpoint = {};
Object.values(MasterData).forEach(({ Mode, Setpoint }) => {
  mapMode2Setpoint[Mode] = Setpoint;
});

// The device doesn't answer directly after a command: wait before reading back (ms)
const READ_BACK_DELAY = 5000;
const READ_BACK_RETRY_DELAY = 10000;

class ZXT600 extends ZwaveDevice {

  async onNodeInit({ node }) {
    // enable debugging
    // this.enableDebug();

    // print the node's info to the console
    // this.printNode();

    // Devices paired before these capabilities were added (July 2018) don't have them yet
    const missingCapabilities = ['AC_onoff', 'FAN_mode'].filter((capabilityId) => !this.hasCapability(capabilityId));
    for (const capabilityId of missingCapabilities) {
      this.log('Adding missing capability', capabilityId);
      await this.addCapability(capabilityId).catch(this.error);
    }

    this.registerCapability('measure_temperature', 'SENSOR_MULTILEVEL', {
      getOpts: {
        getOnStart: true, // get the initial value on app start
      },
    });

    this.registerCapability('measure_battery', 'BATTERY');
    this.registerCapability('alarm_battery', 'BATTERY');

    this.registerCapability('AC_mode', 'THERMOSTAT_MODE', {
      getOpts: {
        getOnStart: true, // get the initial value on app start
        pollInterval: 'poll_interval_THERMOSTAT_MODE', // maps to device settings
        pollMultiplication: 60000,
      },
      get: 'THERMOSTAT_MODE_GET', // RAW NodeID, 0x40,0x02
      set: 'THERMOSTAT_MODE_SET',
      setParserV3: (value) => {
        this.log('Setting mode to:', value);
        // >>> Update thermostat setpoint based on matching thermostat mode
        const setPointType = mapMode2Setpoint[value];

        // Update setPoint Value or trigger get command to retrieve setpoint
        if (setPointType !== 'not supported') {
          this.setCapabilityValue('target_temperature', this.getStoreValue(`thermostatSetpointValue.${setPointType}`) || null).catch(this.error);
        } else {
          this.setCapabilityValue('target_temperature', null).catch(this.error);
        }

        // Update AC_onoff capability
        this.setCapabilityValue('AC_onoff', value !== 'Off').catch(this.error);

        // Update thermostat mode
        this.setStoreValue('thermostatSetpointType', setPointType).catch(this.error);

        return {
          Level: {
            'No of Manufacturer Data fields': 0,
            Mode: value,
          },
          'Manufacturer Data': Buffer.from([0]),
        };
      },
      report: 'THERMOSTAT_MODE_REPORT',
      reportParserV3: (report) => {
        if (!report) return null;
        if (Object.prototype.hasOwnProperty.call(report, 'Level') && Object.prototype.hasOwnProperty.call(report.Level, 'Mode')) {
          this.log('Mode Report received:', report.Level.Mode);

          // Update thermostat setpoint based on matching thermostat mode
          const setPointType = mapMode2Setpoint[report.Level.Mode];
          // Ignore modes the app doesn't support (e.g. Auto, Auxiliary Heat, Furnace)
          if (typeof setPointType === 'undefined') {
            this.error('Unsupported thermostat mode reported:', report.Level.Mode);
            return null;
          }
          this.setStoreValue('thermostatSetpointType', setPointType).catch(this.error);
          // Update setPoint Value or trigger get command to retrieve setpoint
          if (setPointType !== 'not supported') {
            this.setCapabilityValue('target_temperature', this.getStoreValue(`thermostatSetpointValue.${setPointType}`) || null).catch(this.error);
          } else {
            this.setCapabilityValue('target_temperature', null).catch(this.error);
          }
          this.log('Updated Thermostat setpoint Type', setPointType);

          // Update AC_onoff capability
          this.setCapabilityValue('AC_onoff', report.Level.Mode !== 'Off').catch(this.error);

          // Update thermostat mode
          return report.Level.Mode;
        }
        return null;
      },
    });

    this.registerCapability('target_temperature', 'THERMOSTAT_SETPOINT', {
      getOpts: {
        getOnStart: true,
        pollInterval: 'poll_interval_THERMOSTAT_SETPOINT', // maps to device settings
        pollMultiplication: 60000,
      },
      getParser: () => {
        const setPointType = this.readBackSetpointType || (this.getStoreValue('thermostatSetpointType') !== 'not supported' ? this.getStoreValue('thermostatSetpointType') || 'Heating 1' : 'Heating 1');
        return {
          Level: {
            'Setpoint Type': setPointType,
          },
        };
      },
      set: 'THERMOSTAT_SETPOINT_SET',
      setParser(value) {
        const setPointType = this.getStoreValue('thermostatSetpointType') || 'Heating 1';
        // Off, Resume, Fan only and Away have no setpoint: don't send an invalid setpoint type
        if (setPointType === 'not supported') {
          throw new Error('The temperature cannot be set in this thermostat mode');
        }

        // Round to 0.5 °C and send with precision 1 (value in 0.1 °C)
        const roundedValue = Math.round(value * 2) / 2;
        const bufferValue = Buffer.alloc(2);
        bufferValue.writeUInt16BE(Math.round(roundedValue * 10));

        this.setStoreValue(`thermostatSetpointValue.${setPointType}`, roundedValue).catch(this.error);
        this.scheduleSetpointReadBack(setPointType);

        return {
          Level: {
            'Setpoint Type': setPointType,
          },
          Level2: {
            Size: 2,
            Scale: 0,
            Precision: 1,
          },
          Value: bufferValue,
        };
      },
      report: 'THERMOSTAT_SETPOINT_REPORT',
      reportParser: (report) => {
        if (report && Object.prototype.hasOwnProperty.call(report, 'Level2')
          && Object.prototype.hasOwnProperty.call(report.Level2, 'Scale')
          && Object.prototype.hasOwnProperty.call(report.Level2, 'Precision')
          && report.Level2.Scale === 0
          && typeof report.Level2.Size !== 'undefined') {
          let readValue;
          try {
            readValue = report.Value.readUIntBE(0, report.Level2.Size);
          } catch (err) {
            return null;
          }

          if (typeof readValue !== 'undefined') {
            const setPointValue = readValue / 10 ** report.Level2.Precision;
            const setPointType = report.Level['Setpoint Type'];

            this.log('Setpoint Report received: Setpoint type', setPointType, ' Setpoint value', setPointValue);

            // Store the reported setpoint of this setpoint type
            this.setStoreValue(`thermostatSetpointValue.${setPointType}`, setPointValue).catch(this.error);
            // If setPointType === this.thermostatSetpointType, return the setPointValue to update the UI, else return nul
            if (setPointType === this.getStoreValue('thermostatSetpointType')) {
              this.log('Thermostat setpoint updated on UI to', setPointValue);
              return setPointValue;
            }

            return null;
          }
          return null;
        }
        return null;
      },
    });

    this.registerCapability('FAN_mode', 'THERMOSTAT_FAN_MODE', {
      getOpts: {
        // getOnOnline: true,
        getOnStart: true, // get the initial value on app start
        pollInterval: 'poll_interval_THERMOSTAT_FAN_MODE', // maps to device settings
        pollMultiplication: 60000,
      },
      get: 'THERMOSTAT_FAN_MODE_GET',
      set: 'THERMOSTAT_FAN_MODE_SET',
      setParserV4: (value) => {
        this.log('Setting FAN mode to:', value);
        // A fan command can switch the device on: read the thermostat mode back
        this.scheduleReadBack('mode', () => this.refreshCapabilityValue('AC_mode', 'THERMOSTAT_MODE'));

        return {
          Properties1: {
            'Fan Mode': value,
            Off: false,
          },
        };
      },
      report: 'THERMOSTAT_FAN_MODE_REPORT',
      reportParserV4: (report) => {
        if (!report) return null;
        // Version 4 reports the fan mode in Properties1, the same field as in the set command
        if (Object.prototype.hasOwnProperty.call(report, 'Properties1') && Object.prototype.hasOwnProperty.call(report.Properties1, 'Fan Mode')) {
          this.log('FAN Mode Report received:', report.Properties1['Fan Mode']);
          return report.Properties1['Fan Mode'];
        }
        return null;
      },
    });
  }

  // The device stores whole degrees and can miss a setpoint sent directly after another command:
  // read back the setpoint that it really has
  scheduleSetpointReadBack(setPointType) {
    this.scheduleReadBack(`setpoint.${setPointType}`, () => {
      // The getParser runs synchronously in this call and reads the type
      this.readBackSetpointType = setPointType;
      const read = this.refreshCapabilityValue('target_temperature', 'THERMOSTAT_SETPOINT');
      this.readBackSetpointType = null;
      return read;
    });
  }

  // Read a value once after the last command, and retry once if the device doesn't answer
  scheduleReadBack(id, read, delay = READ_BACK_DELAY, retry = true) {
    this.readBackTimeouts = this.readBackTimeouts || {};
    this.homey.clearTimeout(this.readBackTimeouts[id]);
    const timeout = this.homey.setTimeout(() => {
      read().catch(() => {
        // The library logs the error; skip the retry when a newer read is scheduled
        if (retry && timeout === this.readBackTimeouts[id]) this.scheduleReadBack(id, read, READ_BACK_RETRY_DELAY, false);
      });
    }, delay);
    this.readBackTimeouts[id] = timeout;
  }

  onDeleted() {
    Object.values(this.readBackTimeouts || {}).forEach((timeout) => this.homey.clearTimeout(timeout));
    this.readBackTimeouts = {};
    super.onDeleted();
  }

}
module.exports = ZXT600;
