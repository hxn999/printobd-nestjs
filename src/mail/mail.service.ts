import { Injectable, Logger } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class MailService {
  private transporter: nodemailer.Transporter;
  private readonly logger = new Logger(MailService.name);

  private readonly from: string;

  constructor(private configService: ConfigService) {
    // No fallbacks: credentials come from the environment or the app refuses
    // to start (see src/config/env.validation.ts). Never inline them here.
    const port = Number(this.configService.getOrThrow<string>('SMTP_PORT'));
    this.transporter = nodemailer.createTransport({
      host: this.configService.getOrThrow<string>('SMTP_HOST'),
      port,
      secure: port === 465,
      auth: {
        user: this.configService.getOrThrow<string>('SMTP_USER'),
        pass: this.configService.getOrThrow<string>('SMTP_PASS'),
      },
    });
    this.from = this.configService.getOrThrow<string>('SMTP_FROM');
  }

  async sendPasswordResetEmail(to: string, token: string) {
    const htmlContent = `
    <html lang="en">
    <head>
      <meta charset="UTF-8">
      <title>Password Reset</title>
      <style>
        body { font-family: sans-serif; background-color: #FFFFF4; margin: 0; padding: 0; }
        .container { max-width: 600px; margin: 50px auto; padding: 30px; background-color: #FFFFFF; border-radius: 10px; text-align: center; }
        .token { display: inline-block; font-size: 24px; font-weight: bold; letter-spacing: 4px; padding: 15px 25px; background-color: #f0f0f0; border-radius: 8px; margin-bottom: 20px; }
      </style>
    </head>
    <body>
      <div class="container">
        <h1>Password Reset</h1>
        <p>Use the following token to reset your password. It expires in 15 minutes.</p>
        <div class="token">${token}</div>
        <p>If you did not request a password reset, you can safely ignore this email.</p>
      </div>
    </body>
    </html>
    `;

    try {
      await this.transporter.sendMail({
        from: this.from,
        to,
        subject: 'Password Reset Token',
        html: htmlContent,
      });
      this.logger.log(`Password reset email sent to ${to}`);
    } catch (e) {
      this.logger.error(`Error sending email to ${to}`, e);
    }
  }
}
