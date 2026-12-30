'use strict';

const { ZwaveDevice } = require('homey-zwavedriver');

// Thermostat modes and their setpoint types; a model can override setpoint types
const MODE_SETPOINT_TYPES = {
  Heat: 'Heating 1',
  Cool: 'Cooling 1',
  'Auto Changeover': 'Auto changeover',
  'Dry Air': 'Dry Air',
  Off: 'not supported',
  Resume: 'not supported',
  'Fan Only': 'not supported',
  AWAY: 'not supported',
};

// Configuration parameters
const PARAMETER_IR_CODE = 27;
const PARAMETER_LEARNT_CODES = 35;

// The device doesn't answer directly after a command: wait before reading back (ms)
const READ_BACK_DELAY = 5000;
const READ_BACK_RETRY_DELAY = 10000;
// Delays (ms) before the IR code is read from the device
const IR_CODE_START_DELAY = 15000;
const IR_CODE_READ_BACK_DELAY = 10000; // often no answer within 5 s after a new code
const IR_CODE_LEARNING_DELAY = 60000;
const IR_CODE_RETRY_DELAY = 15000;
// Time (ms) that a rejected IR code is shown while the previous code still works
const REJECTED_WARNING_DURATION = 600000;

/**
 * Shared base class of the Z-Wave to AC IR extenders (ZXT-120, ZXT-600).
 * A driver's device.js only describes the differences of its model.
 */
class RemotecAcDevice extends ZwaveDevice {

  /**
   * Differences per model
   * @returns {object} model
   * @returns {number} model.modeVersion - version of the THERMOSTAT_MODE parsers
   * @returns {number} model.fanVersion - version of the THERMOSTAT_FAN_MODE parsers
   * @returns {string} model.fanField - field with the fan mode in the set and report commands
   * @returns {object} [model.setpointTypes] - setpoint types that differ from MODE_SETPOINT_TYPES
   * @returns {string} [model.temperaturePollSetting] - setting with the temperature poll interval
   */
  get model() {
    throw new Error('model is not defined');
  }

  async onNodeInit({ node }) {
    const {
      modeVersion, fanVersion, fanField, setpointTypes, temperaturePollSetting,
    } = this.model;
    const modeSetpointTypes = { ...MODE_SETPOINT_TYPES, ...setpointTypes };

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
        // maps to device settings
        ...(temperaturePollSetting && { pollInterval: temperaturePollSetting, pollMultiplication: 60000 }),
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
      [`setParserV${modeVersion}`]: (value) => {
        this.log('Setting mode to:', value);
        // >>> Update thermostat setpoint based on matching thermostat mode
        const setPointType = modeSetpointTypes[value];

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
      [`reportParserV${modeVersion}`]: (report) => {
        if (!report) return null;
        if (Object.prototype.hasOwnProperty.call(report, 'Level') && Object.prototype.hasOwnProperty.call(report.Level, 'Mode')) {
          this.log('Mode Report received:', report.Level.Mode);

          // Update thermostat setpoint based on matching thermostat mode
          const setPointType = modeSetpointTypes[report.Level.Mode];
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
      get: 'THERMOSTAT_FAN_MODE_GET', // RAW NodeID, 0x44,0x02
      set: 'THERMOSTAT_FAN_MODE_SET',
      [`setParserV${fanVersion}`]: (value) => {
        this.log('Setting FAN mode to:', value);
        // A fan command can switch the device on: read the thermostat mode back
        this.scheduleReadBack('mode', () => this.refreshCapabilityValue('AC_mode', 'THERMOSTAT_MODE'));

        return {
          [fanField]: {
            'Fan Mode': value,
            Off: false,
          },
        };
      },
      report: 'THERMOSTAT_FAN_MODE_REPORT',
      [`reportParserV${fanVersion}`]: (report) => {
        if (!report) return null;
        if (report[fanField] && Object.prototype.hasOwnProperty.call(report[fanField], 'Fan Mode')) {
          this.log('FAN Mode Report received:', report[fanField]['Fan Mode']);
          return report[fanField]['Fan Mode'];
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

    // Read values back again until the check shows that the code is still missing
    if (changedKeys.includes('IR_code_number') || changedKeys.includes('IR_code_learning')) this.irCodeMissing = false;

    if (changedKeys.includes('IR_code_number')) {
      this.scheduleIrCodeCheck({ delay: IR_CODE_READ_BACK_DELAY, requestedCode: newSettings.IR_code_number });
    } else if (changedKeys.includes('IR_code_learning')) {
      this.scheduleIrCodeCheck({ delay: IR_CODE_LEARNING_DELAY });
    }
    return result;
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
    // Without an IR code the device doesn't answer these requests
    if (this.irCodeMissing) return;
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
    this.irCodeMissing = irCode === 0 && !hasLearntCodes;
    if (this.getSetting('IR_code_number') !== irCode) {
      await this.setSettings({ IR_code_number: irCode });
    }

    this.homey.clearTimeout(this.rejectedWarningTimer);
    if (typeof requestedCode === 'number' && requestedCode !== irCode) {
      this.error('IR code', requestedCode, 'not accepted, the device uses', irCode);
      await this.setWarning(this.homey.__('ir_code.rejected', { code: requestedCode }));
      if (!this.irCodeMissing) {
        this.rejectedWarningTimer = this.homey.setTimeout(() => {
          this.unsetWarning().catch(this.error);
        }, REJECTED_WARNING_DURATION);
      }
    } else if (this.irCodeMissing) {
      await this.setWarning(this.homey.__('ir_code.missing'));
    } else {
      await this.unsetWarning();
    }
  }

  onDeleted() {
    Object.values(this.readBackTimeouts || {}).forEach((timeout) => this.homey.clearTimeout(timeout));
    this.readBackTimeouts = {};
    this.homey.clearTimeout(this.irCodeTimer);
    this.homey.clearTimeout(this.rejectedWarningTimer);
    // Prevent a retry of a read that is still running
    this.irCodeTimer = null;
    super.onDeleted();
  }

}

module.exports = RemotecAcDevice;
