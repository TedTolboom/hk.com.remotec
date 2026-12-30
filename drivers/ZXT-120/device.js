'use strict';

// Add previous mode for RESUME Mode

const { ZwaveDevice } = require('homey-zwavedriver');

// Documentation:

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
    Setpoint: 'Auto changeover',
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

// Configuration parameters
const PARAMETER_IR_CODE = 27;
const PARAMETER_LEARNT_CODES = 35;

// Delays (ms) before the IR code is read from the device
const IR_CODE_START_DELAY = 15000;
const IR_CODE_READ_BACK_DELAY = 5000;
const IR_CODE_LEARNING_DELAY = 60000;
const IR_CODE_RETRY_DELAY = 30000;
// Time (ms) that a rejected IR code is shown while the previous code still works
const REJECTED_WARNING_DURATION = 600000;

class ZXT120 extends ZwaveDevice {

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
        pollInterval: 'poll_interval_TEMPERATURE', // maps to device settings
        pollMultiplication: 60000,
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
      setParserV2: (value) => {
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
      reportParserV2: (report) => {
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
        const setPointType = (this.getStoreValue('thermostatSetpointType') !== 'not supported' ? this.getStoreValue('thermostatSetpointType') || 'Heating 1' : 'Heating 1');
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
      get: 'THERMOSTAT_FAN_MODE_GET', // RAW NodeID, 0x44,0x02
      set: 'THERMOSTAT_FAN_MODE_SET',
      setParserV2: (value) => {
        this.log('Setting FAN mode to:', value);
        return {
          Level: {
            'Fan Mode': value,
            Off: false,
          },
        };
      },
      report: 'THERMOSTAT_FAN_MODE_REPORT',
      reportParserV2: (report) => {
        if (!report) return null;
        if (Object.prototype.hasOwnProperty.call(report, 'Level') && Object.prototype.hasOwnProperty.call(report.Level, 'Fan Mode')) {
          this.log('FAN Mode Report received:', report.Level['Fan Mode']);
          return report.Level['Fan Mode'];
        }
        return null;
      },
    });

    // Show the IR code that the device really uses
    this.scheduleIrCodeCheck({ delay: IR_CODE_START_DELAY });
  }

  async onSettings(event) {
    const result = await super.onSettings(event);
    const { changedKeys, newSettings } = event;

    if (changedKeys.includes('IR_code_number')) {
      this.scheduleIrCodeCheck({ delay: IR_CODE_READ_BACK_DELAY, requestedCode: newSettings.IR_code_number });
    } else if (changedKeys.includes('IR_code_learning')) {
      this.scheduleIrCodeCheck({ delay: IR_CODE_LEARNING_DELAY });
    }
    return result;
  }

  // Read the IR code after a delay. A newer check replaces a pending one; retry once when the device doesn't answer
  scheduleIrCodeCheck({ delay, requestedCode, retry = true }) {
    this.homey.clearTimeout(this.irCodeTimer);
    const timer = this.homey.setTimeout(async () => {
      try {
        const irCode = await this.readParameter(PARAMETER_IR_CODE);
        const hasLearntCodes = irCode === 0 && await this.readParameter(PARAMETER_LEARNT_CODES) !== 0;
        // The IR code was changed again while reading
        if (this.irCodeTimer !== timer) return;
        await this.updateIrCode({ irCode, hasLearntCodes, requestedCode });
      } catch (err) {
        this.error('Reading the IR code failed:', err.message);
        if (retry && this.irCodeTimer === timer) {
          this.scheduleIrCodeCheck({ delay: IR_CODE_RETRY_DELAY, requestedCode, retry: false });
        }
      }
    }, delay);
    this.irCodeTimer = timer;
  }

  async readParameter(index) {
    const report = await this.configurationGet({ index });
    const value = report && report['Configuration Value'];
    if (!Buffer.isBuffer(value) || value.length === 0) throw new Error(`No value for parameter ${index}`);
    return value.readUIntBE(0, value.length);
  }

  // Show the IR code of the device in the settings, and warn when it can't control an air conditioner
  async updateIrCode({ irCode, hasLearntCodes, requestedCode }) {
    this.log('IR code of the device:', irCode, 'learnt codes:', hasLearntCodes);
    if (this.getSetting('IR_code_number') !== irCode) {
      await this.setSettings({ IR_code_number: irCode });
    }

    this.homey.clearTimeout(this.rejectedWarningTimer);
    if (typeof requestedCode === 'number' && requestedCode !== irCode) {
      this.error('IR code', requestedCode, 'not accepted, the device uses', irCode);
      await this.setWarning(this.homey.__('ir_code.rejected', { code: requestedCode }));
      if (irCode !== 0 || hasLearntCodes) {
        this.rejectedWarningTimer = this.homey.setTimeout(() => {
          this.unsetWarning().catch(this.error);
        }, REJECTED_WARNING_DURATION);
      }
    } else if (irCode === 0 && !hasLearntCodes) {
      await this.setWarning(this.homey.__('ir_code.missing'));
    } else {
      await this.unsetWarning();
    }
  }

  onDeleted() {
    this.homey.clearTimeout(this.irCodeTimer);
    this.homey.clearTimeout(this.rejectedWarningTimer);
    // Prevent a retry of a read that is still running
    this.irCodeTimer = null;
    super.onDeleted();
  }

}
module.exports = ZXT120;
