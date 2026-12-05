# Silergy SY8089AAAC High-Efficiency 2A Synchronous Step-Down Regulator (Datasheet Excerpt)

- **PART**: `SY8089` / `SY8089AAAC` (SOT23-5)
- **General Description**: High efficiency 1.5MHz synchronous step-down DC/DC regulator capable of delivering up to 2A output current.

## 1. Absolute Maximum Ratings (Over operating free-air temperature)
- Supply Input Voltage (`IN` <= `6.0V`): `-0.3V` to `6.0V` (Recommended Operating Range: `2.7V` to `5.5V`)
- Enable Input Voltage (`EN` <= `6.0V`): `-0.3V` to `IN + 0.3V` (Max `6.0V`)
- LX Pin Voltage (`LX` <= `6.0V`): `-0.3V` to `6.0V`
- Feedback Voltage (`FB` <= `4.0V`): `-0.3V` to `4.0V`

## 2. Pin Functions & Design Rules
- **Pin 1 (`EN`)**: Enable control. High to turn on the regulator, low to turn off. **PIN_RULE: EN MUST_NOT_FLOAT (Do not leave floating! Tie to IN via resistor if input <= 5.5V, or drive from MCU GPIO).**
- **Pin 2 (`GND`)**: Ground pin.
- **Pin 3 (`LX`)**: Switching node; connect external 2.2uH inductor here.
- **Pin 4 (`IN`)**: Input power supply pin. Must be bypassed with a >= 10uF X5R/X7R ceramic capacitor close to `IN` and `GND`. **Applying 12V or 24V directly to IN will cause immediate avalanche breakdown.**
- **Pin 5 (`FB`)**: Output feedback pin; internal reference voltage `V_REF = 0.6V`. `V_OUT = 0.6V * (1 + R_TOP / R_BOT)`.
